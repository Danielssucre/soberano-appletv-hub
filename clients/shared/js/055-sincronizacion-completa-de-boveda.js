        // ==========================================
        // H. SINCRONIZACIÓN COMPLETA DE BÓVEDA (/mushoku)
        // ==========================================
        async function syncFullVaultLibrary() {
            try {
                const resp = await fetch('/mushoku');
                const text = await resp.text();
                const match = text.match(/const\s+DEFAULT_LIBRARY\s*=\s*(\[\s*\{.*?\n\s*\]);/s);
                if (match) {
                    const fullLib = JSON.parse(match[1]);
                    if (Array.isArray(fullLib) && fullLib.length >= 4) {
                        activeLibrary = fullLib;
                        renderVaultRow();
                    }
                }
            } catch(e) {
                console.log('Sincronización silenciosa con /mushoku completa.');
            }
        }

