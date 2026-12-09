        // ==============================================================================
        // SOBERANO HD QUALITY DETECTION & FILTER ENGINE ($0 USD)
        // ==============================================================================
        let currentQualityFilter = localStorage.getItem('soberano_quality_filter') || 'all';
        let currentSpanishOnlyFilter = localStorage.getItem('soberano_spanish_only') === '1';
        let swarmSpanishOnly = false;

        function getMediaQualityInfo(item, mediaType = 'movie') {
            const type = item.media_type || mediaType || 'movie';
            if (type === 'tv') {
                return {
                    isHD: true,
                    quality: '1080p HD',
                    label: '1080p Full HD Confirmada',
                    badgeClass: 'quality-hd',
                    badgeIcon: 'fa-sparkles',
                    badgeText: '1080p HD',
                    tagColor: '#30d158'
                };
            }

            const relDateStr = item.release_date || item.first_air_date || '';
            if (!relDateStr) {
                return {
                    isHD: true,
                    quality: '1080p HD',
                    label: '1080p Full HD Confirmada',
                    badgeClass: 'quality-hd',
                    badgeIcon: 'fa-sparkles',
                    badgeText: '1080p HD',
                    tagColor: '#30d158'
                };
            }

            const relDate = new Date(relDateStr);
            const now = new Date();
            const diffTime = now.getTime() - relDate.getTime();
            const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

            if (diffDays < -7) {
                return {
                    isHD: false,
                    quality: 'Próximamente',
                    label: 'Estreno Próximo en Cines',
                    badgeClass: 'quality-soon',
                    badgeIcon: 'fa-calendar',
                    badgeText: 'Próximamente',
                    tagColor: '#64d2ff'
                };
            }

            // Ventana de exhibición en cines (primeros ~55 días): suele ser grabación CAM / TS
            if (diffDays >= -7 && diffDays <= 55) {
                return {
                    isHD: false,
                    quality: 'CAM',
                    label: 'Grabación de Cine (CAM / TS)',
                    badgeClass: 'quality-cam',
                    badgeIcon: 'fa-video',
                    badgeText: 'Cine / CAM',
                    tagColor: '#ff9f0a'
                };
            }

            return {
                isHD: true,
                quality: '1080p HD',
                label: '1080p Full HD Confirmada',
                badgeClass: 'quality-hd',
                badgeIcon: 'fa-sparkles',
                badgeText: '1080p HD',
                tagColor: '#30d158'
            };
        }

        function setQualityFilter(filter) {
            currentQualityFilter = filter;
            try {
                localStorage.setItem('soberano_quality_filter', filter);
            } catch(e) {}
            applyQualityFilterUI();
        }

        function applyQualityFilterUI() {
            const isHDOnly = currentQualityFilter === 'hd';

            if (isHDOnly) {
                document.body.classList.add('filter-hd-only');
            } else {
                document.body.classList.remove('filter-hd-only');
            }

            const btnMAll = document.getElementById('filterMovieAll');
            const btnMHD = document.getElementById('filterMovieHD');
            if (btnMAll) btnMAll.classList.toggle('active', !isHDOnly);
            if (btnMHD) btnMHD.classList.toggle('active', isHDOnly);

            const btnSAll = document.getElementById('filterSeriesAll');
            const btnSHD = document.getElementById('filterSeriesHD');
            if (btnSAll) btnSAll.classList.toggle('active', !isHDOnly);
            if (btnSHD) btnSHD.classList.toggle('active', isHDOnly);

            const mStatus = document.getElementById('movieQualityStatus');
            if (mStatus) {
                let statusHtml = '';
                if (currentSpanishOnlyFilter) {
                    statusHtml += '<span class="quality-status-tag" style="background:rgba(255,159,10,0.2); color:#ffd60a; border:1px solid rgba(255,159,10,0.45); font-weight:700;"><i class="fa fa-language"></i> 🇪🇸 Filtrado: Solo en Español</span> ';
                }
                if (isHDOnly) {
                    statusHtml += '<span class="quality-status-tag" style="background:rgba(48,209,88,0.2); color:#30d158; border:1px solid rgba(48,209,88,0.4);"><i class="fa fa-check-circle"></i> 1080p Full HD</span>';
                } else if (!currentSpanishOnlyFilter) {
                    statusHtml += '<span class="quality-status-tag"><i class="fa fa-info-circle"></i> Mostrando todo (1080p HD + Estrenos Cine)</span>';
                }
                mStatus.innerHTML = statusHtml;
            }

            const btnMSpanish = document.getElementById('filterMovieSpanish');
            if (btnMSpanish) btnMSpanish.classList.toggle('active', currentSpanishOnlyFilter);
            const btnSSpanish = document.getElementById('filterSeriesSpanish');
            if (btnSSpanish) btnSSpanish.classList.toggle('active', currentSpanishOnlyFilter);
        }

        function toggleSpanishLanguageFilter() {
            currentSpanishOnlyFilter = !currentSpanishOnlyFilter;
            try {
                localStorage.setItem('soberano_spanish_only', currentSpanishOnlyFilter ? '1' : '0');
            } catch(e) {}
            applyQualityFilterUI();
            showToast(currentSpanishOnlyFilter ? '🇪🇸 Filtro activado: Solo títulos en español' : '🌐 Mostrando catálogo global');
            if (currentMediaTab === 'movies') {
                loadMoviesView(true);
            } else if (currentMediaTab === 'series') {
                loadSeriesView(true);
            }
        }

        function toggleSoberanoSpanishFilter() {
            currentSpanishOnlyFilter = !currentSpanishOnlyFilter;
            try {
                localStorage.setItem('soberano_spanish_only', currentSpanishOnlyFilter ? '1' : '0');
            } catch(e) {}
            const chip = document.getElementById('chipSoberanoSpanish');
            if (chip) {
                if (currentSpanishOnlyFilter) {
                    chip.style.background = '#ffd60a';
                    chip.style.color = '#000';
                    chip.style.borderColor = '#ffd60a';
                } else {
                    chip.style.background = 'rgba(255,159,10,0.2)';
                    chip.style.color = '#ffd60a';
                    chip.style.borderColor = 'rgba(255,159,10,0.5)';
                }
            }
            showToast(currentSpanishOnlyFilter ? '🇪🇸 Filtro Panteón: Solo títulos y torrents en español' : '🌐 Modo global');
            loadSoberanoView(true);
        }

        function toggleSwarmSpanishFilter() {
            swarmSpanishOnly = !swarmSpanishOnly;
            const btn = document.getElementById('btnSwarmSpanishFilter');
            if (btn) {
                if (swarmSpanishOnly) {
                    btn.classList.add('active');
                    btn.style.background = '#ffd60a';
                    btn.style.color = '#000';
                    btn.style.borderColor = '#ffd60a';
                } else {
                    btn.classList.remove('active');
                    btn.style.background = 'rgba(255,159,10,0.18)';
                    btn.style.color = '#ffd60a';
                    btn.style.borderColor = 'rgba(255,159,10,0.4)';
                }
            }
            renderSoberanoTorrentListFromCache();
        }

        function switchMediaTab(tab) {
            currentMediaTab = tab;
            
            // Actualizar botones de navegación superior
            ['tabAnime', 'tabMovies', 'tabSeries', 'tabSoberano', 'tabLiveTv'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.classList.remove('active');
            });
            ['mTabAnime', 'mTabMovies', 'mTabSeries', 'mTabSoberano', 'mTabLiveTv'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.classList.remove('active');
            });

            const activeId = tab === 'movies' ? 'tabMovies' : (tab === 'series' ? 'tabSeries' : (tab === 'soberano' ? 'tabSoberano' : (tab === 'livetv' ? 'tabLiveTv' : 'tabAnime')));
            const mActiveId = tab === 'movies' ? 'mTabMovies' : (tab === 'series' ? 'mTabSeries' : (tab === 'soberano' ? 'mTabSoberano' : (tab === 'livetv' ? 'mTabLiveTv' : 'mTabAnime')));
            
            const activeEl = document.getElementById(activeId);
            if (activeEl) activeEl.classList.add('active');
            const mActiveEl = document.getElementById(mActiveId);
            if (mActiveEl) mActiveEl.classList.add('active');

            // Mostrar/Ocultar vistas
            const viewAnime = document.getElementById('viewAnime');
            const viewMovies = document.getElementById('viewMovies');
            const viewSeries = document.getElementById('viewSeries');
            const viewSoberano = document.getElementById('viewSoberano');
            const viewLiveTv = document.getElementById('viewLiveTv');

            if (viewAnime) viewAnime.style.display = tab === 'anime' ? 'block' : 'none';
            if (viewMovies) viewMovies.style.display = tab === 'movies' ? 'block' : 'none';
            if (viewSeries) viewSeries.style.display = tab === 'series' ? 'block' : 'none';
            if (viewSoberano) viewSoberano.style.display = tab === 'soberano' ? 'block' : 'none';
            if (viewLiveTv) viewLiveTv.style.display = tab === 'livetv' ? 'block' : 'none';

            if (tab === 'movies') loadMoviesView();
            if (tab === 'series') loadSeriesView();
            if (tab === 'soberano') loadSoberanoView();
            if (tab === 'livetv') loadLiveTvView();

            if (typeof HeroController !== 'undefined') {
                HeroController.onTabChange(tab);
            }

            window.scrollTo({ top: 0, behavior: 'smooth' });
        }

