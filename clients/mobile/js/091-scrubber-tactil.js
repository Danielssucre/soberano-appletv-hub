        // [Panteón · solo iPad/móvil] Extraído de clients/shared; no se incluye en el build de la TV.
        // Touch Scrubber Ergonomics for iPadOS & Mobile
        function initScrubberTouchSupport() {
            const container = document.getElementById('scrubberContainer');
            if (!container) return;

            let isDragging = false;

            const handleScrub = (clientX) => {
                if (!video || !video.duration || serverMode === 'iframe') return;
                const rect = container.getBoundingClientRect();
                const pos = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
                video.currentTime = pos * video.duration;
            };

            container.addEventListener('pointerdown', (e) => {
                isDragging = true;
                try { container.setPointerCapture(e.pointerId); } catch(err) {}
                handleScrub(e.clientX);
            });

            container.addEventListener('pointermove', (e) => {
                if (isDragging) handleScrub(e.clientX);
            });

            container.addEventListener('pointerup', (e) => {
                isDragging = false;
                try { container.releasePointerCapture(e.pointerId); } catch(err) {}
            });

            container.addEventListener('pointercancel', (e) => {
                isDragging = false;
            });
        }
