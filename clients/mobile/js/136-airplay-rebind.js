        // [Panteón · solo iPad/móvil] Extraído de clients/shared; no se incluye en el build de la TV.
        function scheduleAirPlaySubtitleRebind(videoEl) {
            __airplayRebindTimers.forEach(t => clearTimeout(t));
            __airplayRebindTimers = [];
            [1500, 4000, 8000].forEach(ms => {
                __airplayRebindTimers.push(setTimeout(() => {
                    if (!videoEl || !videoEl.webkitCurrentPlaybackTargetIsWireless || !subtitlesEnabled || !videoEl.textTracks) return;
                    const esTracks = [];
                    for (let i = 0; i < videoEl.textTracks.length; i++) {
                        const t = videoEl.textTracks[i];
                        if (t.language === 'es' || t.label === 'Español' || t.id === 'soberanoNativeEsTrack') esTracks.push(t);
                    }
                    esTracks.forEach(t => { t.mode = 'disabled'; });
                    setTimeout(() => { if (subtitlesEnabled) enforceSpanishTracks(videoEl); }, 250);
                }, ms));
            });
        }
