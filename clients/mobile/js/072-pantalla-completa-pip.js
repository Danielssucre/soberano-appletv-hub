        // [Panteón · solo iPad/móvil] Extraído de clients/shared; no se incluye en el build de la TV.
        // Pantalla Completa Nativa iOS (Activa reproductor AVPlayer nativo con controles AirPlay del sistema)
        function toggleNativeFullscreen() {
            if (!video) return;
            try {
                if (video.webkitEnterFullscreen) {
                    video.webkitEnterFullscreen();
                } else if (video.requestFullscreen) {
                    video.requestFullscreen();
                } else if (video.webkitRequestFullscreen) {
                    video.webkitRequestFullscreen();
                } else {
                    triggerAirPlay();
                }
            } catch(e) {
                console.warn('Error activando pantalla completa nativa:', e);
                triggerAirPlay();
            }
        }

        // Picture-in-Picture nativo iPadOS
        function togglePiP() {
            if (video.webkitSupportsPresentationMode && typeof video.webkitSetPresentationMode === 'function') {
                const currentMode = video.webkitPresentationMode;
                video.webkitSetPresentationMode(currentMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
            } else if (document.pictureInPictureElement) {
                document.exitPictureInPicture();
            } else if (video.requestPictureInPicture) {
                video.requestPictureInPicture();
            } else {
                showToast('PiP no disponible en este modo');
            }
        }
