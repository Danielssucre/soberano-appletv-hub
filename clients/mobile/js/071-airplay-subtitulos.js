        // [Panteón · solo iPad/móvil] Extraído de clients/shared; no se incluye en el build de la TV.
        function syncAirPlayHlsSubtitleManifest(explicitSubUrl = null) {
            if (!video || !subtitlesEnabled) return;
            const isAppleWebKitHls = !window.webOS && !navigator.userAgent.includes('Web0S') && video.canPlayType('application/vnd.apple.mpegurl');
            if (!isAppleWebKitHls || !PROXY_BASE) return;

            const currentSrc = video.currentSrc || video.src || tmdbDirectStreamUrl || '';
            if (!currentSrc || (!currentSrc.includes('.m3u8') && !currentSrc.includes('/api/torrent/hls/'))) return;

            // SOBERANO TORRENT P2P: index.m3u8 ya es un Multivariant Master Playlist nativo (#EXT-X-MEDIA:TYPE=SUBTITLES).
            // Prohibido re-envolverlo (causa doble master anidado que rompe los subtítulos en AirPlay).
            if (currentSrc.includes('/api/torrent/hls/')) {
                enforceSpanishTracks(video);
                return;
            }

            if (!currentSrc.includes('/api/hls_sub_master.m3u8')) {
                lastRawBaseHlsUrl = currentSrc;
            }
            const baseStreamUrl = lastRawBaseHlsUrl || tmdbDirectStreamUrl || currentSrc;
            if (!baseStreamUrl || baseStreamUrl.includes('/api/hls_sub_master.m3u8')) return;

            const subHttpUrl = explicitSubUrl || currentCustomSub || `${window.location.origin}/subtitles/active_es.vtt`;
            const targetMasterUrl = `${PROXY_BASE}/api/hls_sub_master.m3u8?stream=${encodeURIComponent(baseStreamUrl)}&sub=${encodeURIComponent(subHttpUrl)}`;

            if (video.src === targetMasterUrl) {
                enforceSpanishTracks(video);
                return;
            }

            const savedTime = video.currentTime || 0;
            console.log('[AIRPLAY SUBS] Inyectando manifiesto maestro HLS con #EXT-X-MEDIA:TYPE=SUBTITLES:', targetMasterUrl);
            video.src = targetMasterUrl;
            const onRestoreMeta = () => {
                video.removeEventListener('loadedmetadata', onRestoreMeta);
                if (savedTime > 0.5) {
                    try { video.currentTime = savedTime; } catch (e) {}
                }
                enforceSpanishTracks(video);
                video.play().catch(() => {});
            };
            video.addEventListener('loadedmetadata', onRestoreMeta);
            video.play().catch(() => {});
        }
