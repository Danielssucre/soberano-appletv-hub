        // ========================================================
        // SOBERANO FOCUS MANAGER & LIFO STACK ENGINE (tvOS 18)
        // ========================================================
        const FocusManager = {
            history: [],
            isPointerMode: false,

            push(currentEl) {
                if (currentEl && typeof currentEl.focus === 'function') {
                    this.history.push(currentEl);
                }
            },

            popAndRestore(fallbackSelector = '#trackContinue .tv-card') {
                const prev = this.history.pop();
                if (prev && document.body.contains(prev)) {
                    SpatialNav.focusElement(prev, true);
                } else {
                    const fallback = document.querySelector(fallbackSelector) || 
                                     document.querySelector('.catalog-card, .tv-card, .genre-chip.active, .nav-item.active');
                    if (fallback) SpatialNav.focusElement(fallback, true);
                }
            }
        };

        window.addEventListener('mousemove', () => { FocusManager.isPointerMode = true; }, { passive: true });
        window.addEventListener('keydown', (e) => {
            if ([37, 38, 39, 40, 13, 27, 461].includes(e.keyCode)) {
                FocusManager.isPointerMode = false;
            }
        }, { capture: true });

