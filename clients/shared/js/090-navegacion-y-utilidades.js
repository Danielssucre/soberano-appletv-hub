        // ==========================================
        // L. NAVEGACIÓN Y UTILIDADES
        // ==========================================
        function switchNav(tab) {
            document.querySelectorAll('.nav-item, .mobile-tab-item').forEach(btn => btn.classList.remove('active'));
            if (tab === 'home') {
                const h1 = document.getElementById('tabHome'); if (h1) h1.classList.add('active');
                const h2 = document.getElementById('mobileTabHome'); if (h2) h2.classList.add('active');
                scrollToTop();
            } else if (tab === 'vault') {
                const v1 = document.getElementById('tabVault'); if (v1) v1.classList.add('active');
                const v2 = document.getElementById('mobileTabVault'); if (v2) v2.classList.add('active');
                const target = document.getElementById('sectionVault') || document.getElementById('sectionContinue');
                if (target) target.scrollIntoView({ behavior: 'smooth' });
            } else if (tab === 'explore') {
                const e1 = document.getElementById('tabExplore'); if (e1) e1.classList.add('active');
                const e2 = document.getElementById('mobileTabExplore'); if (e2) e2.classList.add('active');
                const target = document.getElementById('sectionExplore');
                if (target) target.scrollIntoView({ behavior: 'smooth' });
            }
        }

        // ProMotion Momentum Scroll Enhancer (Desactivado en webOS para evitar tirones de D-Pad)
        function initMomentumScrollEnhancers() {
            if (window.webOS || navigator.userAgent.includes('Web0S') || navigator.userAgent.includes('SmartTV')) {
                // En webOS TV el D-pad ya centra la tarjeta activa de forma determinista mediante SpatialNav.focusElement
                initScrubberTouchSupport();
                return;
            }
            document.querySelectorAll('.shelf-track, .genres-track').forEach(track => {
                let snapTimer = null;
                if ('onscrollend' in window) {
                    track.addEventListener('scrollend', () => snapShelfToNearest(track), { passive: true });
                } else {
                    track.addEventListener('scroll', () => {
                        clearTimeout(snapTimer);
                        snapTimer = setTimeout(() => snapShelfToNearest(track), 180);
                    }, { passive: true });
                }
            });
            initScrubberTouchSupport();
        }

        function snapShelfToNearest(track) {
            const scrollLeft = track.scrollLeft;
            const items = Array.from(track.children).filter(el => !el.classList.contains('shelf-arrow'));
            if (!items.length) return;

            let nearest = items[0];
            let minDistance = Infinity;

            for (const item of items) {
                const itemLeft = item.offsetLeft - track.offsetLeft;
                const distance = Math.abs(scrollLeft - itemLeft);
                if (distance < minDistance) {
                    minDistance = distance;
                    nearest = item;
                }
            }

            const itemWidth = nearest.offsetWidth || 260;
            if (minDistance < itemWidth * 0.45 && minDistance > 6) {
                const targetScroll = nearest.offsetLeft - track.offsetLeft;
                track.scrollTo({ left: targetScroll, behavior: 'smooth' });
            }
        }

        function scrollToTop() {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }

        function scrollShelf(trackId, amount) {
            const track = document.getElementById(trackId);
            if (track) track.scrollBy({ left: amount, behavior: 'smooth' });
        }

        function showToast(msg) {
            const pill = document.getElementById('toastPill');
            pill.textContent = msg;
            pill.classList.add('show');
            setTimeout(() => pill.classList.remove('show'), 3500);
        }

