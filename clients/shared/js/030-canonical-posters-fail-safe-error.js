        // ==========================================
        
        // ==========================================
        // D0. CANONICAL POSTERS & FAIL-SAFE ERROR HANDLER (CERO IMÁGENES ROTAS)
        // ==========================================
        function getCanonicalPoster(id, title) {
            const cleanId = (id || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
            const cleanTitle = (title || '').toLowerCase();
            
            if (cleanId.includes('mushoku') || cleanTitle.includes('mushoku')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/mushoku-tensei-isekai-ittara-honki-dasu.jpg';
            }
            if (cleanId.includes('clover') || cleanTitle.includes('clover')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/black-clover-tv.jpg';
            }
            if (cleanId.includes('ninku') || cleanTitle.includes('ninku')) {
                return 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx912-3uK0m0NF29Br.jpg';
            }
            if (cleanId.includes('kamui') || cleanTitle.includes('kamui')) {
                return 'data:image/png;base64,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';
            }
            if (cleanId.includes('solo') || cleanId.includes('leveling') || cleanTitle.includes('solo leveling')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/ore-dake-level-up-na-ken.jpg';
            }
            if (cleanId.includes('jujutsu') || cleanTitle.includes('jujutsu')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/jujutsu-kaisen-tv.jpg';
            }
            if (cleanId.includes('yaiba') || cleanTitle.includes('kimetsu')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/kimetsu-no-yaiba.jpg';
            }
            if (cleanId.includes('chainsaw') || cleanTitle.includes('chainsaw')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/chainsaw-man.jpg';
            }
            if (cleanId.includes('frieren') || cleanTitle.includes('frieren')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/sousou-no-frieren.jpg';
            }
            if (cleanId.includes('dandadan') || cleanTitle.includes('dandadan')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/dandadan.jpg';
            }
            if (cleanId.includes('dragon') || cleanTitle.includes('daima')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/dragon-ball-daima.jpg';
            }
            if (cleanId.includes('bleach') || cleanTitle.includes('bleach')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/bleach-sennen-kessen-hen-soukoku-tan.jpg';
            }
            if (cleanId.includes('blue_lock') || cleanTitle.includes('blue lock')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/blue-lock-vs-u-20-japan.jpg';
            }
            if (cleanId.includes('one_piece') || cleanTitle.includes('one piece')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/one-piece.jpg';
            }
            if (cleanId.includes('re_zero') || cleanTitle.includes('re:zero')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/rezero-kara-hajimeru-isekai-seikatsu-3rd-season.jpg';
            }
            if (cleanId.includes('virgin') || cleanTitle.includes('virgin punk')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/virgin-punk-clockwork-girl.jpg';
            }
            if (cleanId.includes('cyberpunk') || cleanTitle.includes('cyberpunk') || cleanTitle.includes('edgerunners')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/cyberpunk-edgerunners.jpg';
            }
            if (cleanId.includes('shingeki') || cleanTitle.includes('shingeki') || cleanTitle.includes('titan')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/shingeki-no-kyojin.jpg';
            }
            if (cleanId.includes('vinland') || cleanTitle.includes('vinland')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/vinland-saga.jpg';
            }
            if (cleanId.includes('naruto') || cleanTitle.includes('naruto')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/naruto-shippuden.jpg';
            }
            if (cleanId.includes('hunter') || cleanTitle.includes('hunter')) {
                return 'https://cdn.jkdesa.com/assets/images/animes/image/hunter-x-hunter-2011.jpg';
            }
            const slug = (id || title || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
            if (!slug) return '';
            return `https://cdn.jkdesa.com/assets/images/animes/image/${slug}.jpg`;
        }

        function getCanonicalSlug(id, title) {
            const rawId = (id || '').trim();
            // Si ya es un slug válido del scraper (contiene guiones y sin mayúsculas/espacios raros)
            if (rawId && !rawId.includes('_') && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(rawId)) {
                return rawId;
            }

            const cleanId = (id || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
            const cleanTitle = (title || '').toLowerCase();
            if (cleanId.includes('mushoku') || cleanTitle.includes('mushoku')) {
                return 'mushoku-tensei-isekai-ittara-honki-dasu';
            }
            if (cleanId.includes('clover') || cleanTitle.includes('clover')) {
                if (cleanId.includes('2') || cleanTitle.includes('2nd') || cleanTitle.includes('segunda') || cleanTitle.includes('2026') || cleanTitle.includes('temporada 2')) {
                    return 'black-clover-2nd-season';
                }
                return 'black-clover-tv';
            }
            if (cleanId.includes('kamui') || cleanTitle.includes('kamui')) {
                return 'ninja-kamui';
            }
            if (cleanId.includes('ninku') || cleanTitle.includes('ninku')) {
                return 'ninku';
            }
            if (cleanId.includes('solo') || cleanId.includes('leveling') || cleanTitle.includes('solo leveling')) {
                if (cleanId.includes('2') || cleanTitle.includes('2') || cleanTitle.includes('shadow')) {
                    return 'ore-dake-level-up-na-ken-season-2-arise-from-the-shadow';
                }
                return 'ore-dake-level-up-na-ken';
            }
            if (cleanId.includes('jujutsu') || cleanTitle.includes('jujutsu')) {
                return 'jujutsu-kaisen-tv';
            }
            if (cleanId.includes('yaiba') || cleanTitle.includes('kimetsu')) {
                return 'kimetsu-no-yaiba';
            }
            if (cleanId.includes('chainsaw') || cleanTitle.includes('chainsaw')) {
                return 'chainsaw-man';
            }
            if (cleanId.includes('frieren') || cleanTitle.includes('frieren')) {
                return 'sousou-no-frieren';
            }
            if (cleanId.includes('dandadan') || cleanTitle.includes('dandadan')) {
                return 'dandadan';
            }
            if (cleanId.includes('daima') || cleanTitle.includes('daima')) {
                return 'dragon-ball-daima';
            }
            if (cleanId.includes('shingeki') || cleanTitle.includes('titan')) {
                return 'shingeki-no-kyojin';
            }
            if (cleanId.includes('vinland')) {
                return 'vinland-saga';
            }
            return (id || title || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        }

        function handleImageError(img, id, title) {
            const errStage = parseInt(img.getAttribute('data-err') || '0', 10);
            if (errStage >= 2) return;
            const canon = getCanonicalPoster(id, title);
            if (errStage === 0 && canon && img.src !== canon) {
                img.setAttribute('data-err', '1');
                img.src = canon;
                return;
            }
            img.setAttribute('data-err', '2');
            img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`
                <svg xmlns="http://www.w3.org/2000/svg" width="400" height="225" viewBox="0 0 400 225">
                    <defs>
                        <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
                            <stop offset="0%" stop-color="#1a2233"/>
                            <stop offset="100%" stop-color="#0a0e17"/>
                        </linearGradient>
                    </defs>
                    <rect width="100%" height="100%" fill="url(#bg)"/>
                    <circle cx="200" cy="95" r="30" fill="#007aff" fill-opacity="0.25"/>
                    <polygon points="193,82 214,95 193,108" fill="#007aff"/>
                    <text x="200" y="155" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="-apple-system, sans-serif" font-weight="700" font-size="15" letter-spacing="0.5">${(title || id || 'ANIME VAULT').toUpperCase()}</text>
                </svg>
            `);
        }

        // D. TOP SHELF ROW 1: CONTINUAR VIENDO
        // ==========================================
        function renderContinueWatchingRow() {
            const track = document.getElementById('trackContinue');
            const history = getPlaybackHistory();
            track.innerHTML = '';

            if (history.length === 0) {
                // Pre-seed con episodios base para visualización inmediata
                const defaultHistory = [
                    {
                        animeId: "mushoku_tensei",
                        title: "Mushoku Tensei: Isekai Ittara Honki Dasu",
                        epTitle: "Ep. 1: Reencarnación sin empleo",
                        episode: 1,
                        thumb: "https://cdn.jkdesa.com/assets/images/animes/image/mushoku-tensei-isekai-ittara-honki-dasu.jpg",
                        progressPct: 65,
                        currentTime: 850,
                        duration: 1420
                    },
                    {
                        animeId: "black_clover",
                        title: "Black Clover (2026)",
                        epTitle: "Ep. 3: El despertar del grimorio",
                        episode: 3,
                        thumb: "https://cdn.jkdesa.com/assets/images/animes/image/black-clover-tv.jpg",
                        progressPct: 40,
                        currentTime: 580,
                        duration: 1440
                    },
                    {
                        animeId: "ninku",
                        title: "NINKU -忍空-",
                        epTitle: "Ep. 1: Fuusuke del Viento",
                        episode: 1,
                        thumb: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx912-3uK0m0NF29Br.jpg",
                        progressPct: 20,
                        currentTime: 300,
                        duration: 1418
                    },
                    {
                        animeId: "ninja_kamui",
                        title: "Ninja Kamui",
                        epTitle: "Ep. 1: Retribución",
                        episode: 1,
                        thumb: "data:image/png;base64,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",
                        progressPct: 80,
                        currentTime: 1100,
                        duration: 1420
                    }
                ];
                savePlaybackHistory(defaultHistory);
                return renderContinueWatchingRow();
            }

            document.getElementById('continueCount').textContent = `${history.length} en curso`;

            history.forEach(item => {
                const animeRef = (activeLibrary && activeLibrary.find(a => a.id === item.animeId)) || CORE_VAULT.find(a => a.id === item.animeId) || {
                    id: item.animeId,
                    title: item.title,
                    poster: item.thumb,
                    banner: item.thumb,
                    synopsis: `Continuar viendo ${item.epTitle} (${item.progressPct}% completado).`,
                    studio: 'En reproducción'
                };
                const card = document.createElement('div');
                card.className = 'tv-card';
                card.setAttribute('tabindex', '0');
                card.__animeData = animeRef;
                card.onclick = () => resumeContinueItem(item);
                card.innerHTML = `
                    <div class="card-thumbnail-wrap">
                        <img class="card-img" src="${item.thumb || getCanonicalPoster(item.animeId, item.title)}" alt="${item.title}" loading="lazy" decoding="async" onerror="handleImageError(this, '${item.animeId || ''}', '${(item.title || '').replace(/'/g, "\\'")}')">
                        <span class="card-pill-tag">${item.progressPct}%</span>
                        <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                        <div class="card-progress-bar">
                            <div class="card-progress-fill" style="width: ${item.progressPct}%;"></div>
                        </div>
                    </div>
                    <div class="card-info">
                        <div class="card-title">${item.title}</div>
                        <div class="card-meta">
                            <span>${item.epTitle}</span>
                        </div>
                    </div>
                `;
                track.appendChild(card);
            });
        }

        function resumeContinueItem(item) {
            if (item.tmdbId || (item.animeId && item.animeId.startsWith('tmdb_'))) {
                const type = item.mediaType || (item.season ? 'tv' : 'movie');
                const tmdbObj = {
                    id: item.tmdbId || item.animeId.replace(/^tmdb_(?:movie|tv)_/, ''),
                    title: item.title,
                    name: item.title,
                    poster_path: item.thumb,
                    media_type: type
                };
                launchTmdbPlayback(tmdbObj, item.season || null, item.episode || null, 'direct_native');
                return;
            }
            const anime = activeLibrary.find(a => a.id === item.animeId) || CORE_VAULT.find(a => a.id === item.animeId);
            if (!anime) return;
            let targetEp = null;
            for (let s of anime.seasons) {
                targetEp = s.episodes.find(e => e.episode === item.episode);
                if (targetEp) break;
            }
            if (!targetEp) targetEp = anime.seasons[0].episodes[0];
            launchEpisodePlayback(anime, targetEp, item.currentTime || 0);
        }

        function getPlaybackHistory() {
            try {
                let hist = JSON.parse(localStorage.getItem('soberano_appletv_history') || '[]');
                let modified = false;
                hist = hist.map(item => {
                    if (item.tmdbId || (item.animeId && item.animeId.startsWith('tmdb_'))) {
                        return item;
                    }
                    const canon = getCanonicalPoster(item.animeId || item.id, item.title);
                    if (!item.thumb || item.thumb.includes('animeflv') || item.thumb.includes('alphacoders') || item.thumb.endsWith('/.jpg') || (canon && item.thumb !== canon)) {
                        if (canon) {
                            item.thumb = canon;
                            modified = true;
                        }
                    }
                    return item;
                });
                if (modified) {
                    savePlaybackHistory(hist);
                }
                return hist;
            } catch(e) {
                return [];
            }
        }

        function savePlaybackHistory(hist) {
            try {
                localStorage.setItem('soberano_appletv_history', JSON.stringify(hist));
            } catch(e){}
        }

        function recordEpisodeHistory(anime, episode, currentTime, duration) {
            let hist = getPlaybackHistory();
            hist = hist.filter(h => !(h.animeId === anime.id && h.episode === episode.episode));
            const pct = duration > 0 ? Math.min(100, Math.round((currentTime / duration) * 100)) : 10;
            hist.unshift({
                animeId: anime.id,
                title: anime.title,
                epTitle: `Episodio ${episode.episode}`,
                episode: episode.episode,
                thumb: (episode.poster && !episode.poster.includes('animeflv') && !episode.poster.includes('alphacoders')) ? episode.poster : getCanonicalPoster(anime.id || anime.slug, anime.title),
                progressPct: pct,
                currentTime: currentTime,
                duration: duration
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

