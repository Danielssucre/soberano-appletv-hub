        // ==========================================
        // F. TOP SHELF ROW 3: TENDENCIAS / NINKI
        // ==========================================
        async function fetchPopularRow() {
            const track = document.getElementById('trackPopular');
            if (!track) return;
            track.innerHTML = '<div class="apple-spinner"></div>';
            try {
                const resp = await fetch(`${PROXY_BASE}/api/popular`);
                const list = await resp.json();
                renderPosterRow(track, list, true);
            } catch(e) {
                console.warn('API popular offline, usando fallback');
                const fallbackPopular = [
                    { rank: 1, title: "One Piece", slug: "one-piece", poster: "https://cdn.jkdesa.com/assets/images/animes/image/one-piece.jpg" },
                    { rank: 2, title: "Solo Leveling Season 2", slug: "ore-dake-level-up-na-ken-season-2-arise-from-the-shadow", poster: "https://cdn.jkdesa.com/assets/images/animes/image/ore-dake-level-up-na-ken-season-2-arise-from-the-shadow.jpg" },
                    { rank: 3, title: "Bleach: Thousand-Year Blood War", slug: "bleach-sennen-kessen-hen-soukoku-tan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/bleach-sennen-kessen-hen-soukoku-tan.jpg" },
                    { rank: 4, title: "Dandadan", slug: "dandadan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dandadan.jpg" },
                    { rank: 5, title: "Blue Lock vs. U-20 Japan", slug: "blue-lock-vs-u-20-japan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/blue-lock-vs-u-20-japan.jpg" },
                    { rank: 6, title: "Dragon Ball Daima", slug: "dragon-ball-daima", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dragon-ball-daima.jpg" }
                ];
                renderPosterRow(track, fallbackPopular, true);
            }
        }

