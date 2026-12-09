// Política de "copia directa" del video H.264: si el origen ya es compatible con la TV (H.264 yuv420p, <=1080p, nivel <=4.1,
// <=4 refs) y su bitrate es razonable, ffmpeg lo copia al HLS sin recodificar (mejor fidelidad y arranque más rápido).
// Si no, se recodifica a 1080p / ~4.2 Mbps, lo que pierde calidad en fuentes de buena calidad.
//
// El límite sube de 6.5 a 9 Mbps: la TV va por Ethernet y el origen se lee igual con o sin recodificar. Se queda en 9 (no más)
// porque el buffer de hls.js en la TV está topado a 12 MB (~10 s a 9 Mbps) y la TV tiene ~1 GB de RAM.
//
// Variable de entorno para volver atrás sin tocar código:  SOBERANO_MAX_COPY_BITRATE=6500000
const envLimit = Number(process.env.SOBERANO_MAX_COPY_BITRATE);
export const MAX_COPY_VIDEO_BITRATE = envLimit > 0 ? envLimit : 9000000;

export function canCopyH264Video(videoStream, bitRate, maxBitRate = MAX_COPY_VIDEO_BITRATE) {
    if (!videoStream) return false;
    const width = Number(videoStream.width) || 0;
    const level = Number(videoStream.level) || 0;
    const refs = Number(videoStream.refs) || 0;
    const br = Number(bitRate) || 0;
    return (
        videoStream.codec_name === 'h264' &&
        videoStream.pix_fmt === 'yuv420p' &&
        width > 0 && width <= 1920 &&
        level > 0 && level <= 41 &&
        refs <= 4 &&
        br > 0 && br <= maxBitRate
    );
}
