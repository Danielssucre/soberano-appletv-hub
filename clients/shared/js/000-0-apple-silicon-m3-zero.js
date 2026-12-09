        // ==========================================
        // 0. APPLE SILICON M3 ZERO-ERROR HARDENING GUARD
        // ==========================================
        window.onerror = function(msg, url, lineNo, columnNo, error) {
            console.warn('[SILICON GUARD]', msg, url, lineNo);
            return true; // suppress alert popups and halts propagation
        };
        window.onunhandledrejection = function(e) {
            console.warn('[SILICON REJECTION]', e.reason);
            e.preventDefault();
        };

