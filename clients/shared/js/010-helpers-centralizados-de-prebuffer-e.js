        // ==========================================
        // [HyperBuffer v3] Helpers Centralizados de Prebuffer e Intención (Chrome 68 Safe)
        // ==========================================
        window._activeMacTurboHost = window._activeMacTurboHost || null;
        var _soberanoPrebufferRecent = {};
        var _soberanoIntentPrebufferTimer = null;

        function triggerSoberanoPrebuffer(params) {
            if (!PROXY_BASE || !params || typeof params !== 'object') return;
            var pairs = [];
            for (var k in params) {
                if (Object.prototype.hasOwnProperty.call(params, k)) {
                    var v = params[k];
                    if (v !== undefined && v !== null && v !== '') {
                        pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
                    }
                }
            }
            if (pairs.length === 0) return;
            var url = PROXY_BASE + '/api/prebuffer?' + pairs.join('&');
            var now = Date.now();
            if (_soberanoPrebufferRecent[url] && (now - _soberanoPrebufferRecent[url]) < 5000) return;
            var keys = Object.keys(_soberanoPrebufferRecent);
            if (keys.length > 60) {
                _soberanoPrebufferRecent = {};
            }
            _soberanoPrebufferRecent[url] = now;
            fetch(url)
                .then(function(r) { return r.json(); })
                .then(function(d) {
                    if (d && d.mac_turbo_host) {
                        window._activeMacTurboHost = d.mac_turbo_host;
                    }
                })
                .catch(function() {});
        }

        function scheduleIntentPrebuffer(params, delayMs) {
            if (_soberanoIntentPrebufferTimer) {
                clearTimeout(_soberanoIntentPrebufferTimer);
                _soberanoIntentPrebufferTimer = null;
            }
            if (!params) return;
            var delay = (typeof delayMs === 'number' && delayMs >= 0) ? delayMs : 350;
            _soberanoIntentPrebufferTimer = setTimeout(function() {
                _soberanoIntentPrebufferTimer = null;
                triggerSoberanoPrebuffer(params);
            }, delay);
        }

        function getForwardBufferSec(videoEl) {
            if (!videoEl || !videoEl.buffered || !videoEl.buffered.length) return 0;
            var cur = videoEl.currentTime || 0;
            for (var i = 0; i < videoEl.buffered.length; i++) {
                try {
                    var s = videoEl.buffered.start(i);
                    var e = videoEl.buffered.end(i);
                    if (s <= cur + 0.5 && e >= cur) {
                        return Math.max(0, e - cur);
                    }
                } catch (errBuf) {}
            }
            return 0;
        }

        function resolveNextAnimePrebufferEp(slugOrId) {
            if (!slugOrId) return 1;
            try {
                var hist = (typeof getPlaybackHistory === 'function') ? (getPlaybackHistory() || []) : [];
                var canonTarget = (typeof getCanonicalSlug === 'function') ? getCanonicalSlug(slugOrId, '') : slugOrId;
                for (var i = 0; i < hist.length; i++) {
                    var h = hist[i];
                    if (!h || h.tmdbId || h.isTmdb) continue;
                    var hSlug = (typeof getCanonicalSlug === 'function') ? getCanonicalSlug(h.animeId || h.slug || '', h.title || '') : (h.animeId || h.slug || '');
                    if (h.animeId === slugOrId || h.slug === slugOrId || (canonTarget && hSlug === canonTarget)) {
                        var epNum = Number(h.episode) || 1;
                        var prog = (typeof h.progress === 'number')
                            ? h.progress
                            : (h.duration > 0 ? ((h.currentTime || 0) / h.duration) : ((h.progressPct || 0) / 100));
                        return prog >= 0.92 ? (epNum + 1) : epNum;
                    }
                }
            } catch (eHist) {}
            return 1;
        }

