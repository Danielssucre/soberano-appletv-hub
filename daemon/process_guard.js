// Política de errores a nivel de proceso del daemon.
//
// Antes: TODA excepción no capturada se tragaba ("daemon sigue vivo"), lo que ocultaba bugs y podía dejar el estado corrupto.
// Ahora: los errores de red transitorios de peers/sockets se ignoran (son normales en P2P); los inesperados se registran con su
// stack y, si se acumulan (>= maxUnknown en windowMs), el proceso sale para que launchd lo reinicie limpio (KeepAlive).
const TRANSIENT_CODES = new Set([
    'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ENOTFOUND',
    'EAI_AGAIN', 'EADDRNOTAVAIL', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END',
    'ERR_SOCKET_CLOSED', 'ERR_HTTP_HEADERS_SENT', 'ERR_STREAM_PUSH_AFTER_EOF', 'ERR_STREAM_CANNOT_PIPE', 'ABORT_ERR', 'ERR_ABORTED'
]);

const TRANSIENT_MESSAGE = /(user-initiated abort|connection failed|ice connection|premature close|socket (?:has been )?(?:ended|hang up|closed)|write after end|stream (?:was )?destroyed|aborted|rtcerror|data channel)/i;

export function isTransientNetworkError(err) {
    if (!err) return false;
    if (err.code && TRANSIENT_CODES.has(String(err.code))) return true;
    const text = `${err.name || ''} ${err.message || ''}`;
    return TRANSIENT_MESSAGE.test(text);
}

// Devuelve una función clasify(err) -> 'fatal-port' | 'transient' | 'unknown' | 'fatal-loop'
export function createErrorPolicy({ now = Date.now, windowMs = 60000, maxUnknown = 3 } = {}) {
    const stamps = [];
    return function classify(err) {
        if (err && err.code === 'EADDRINUSE') return 'fatal-port';
        if (isTransientNetworkError(err)) return 'transient';
        const t = now();
        stamps.push(t);
        while (stamps.length && t - stamps[0] > windowMs) stamps.shift();
        return stamps.length >= maxUnknown ? 'fatal-loop' : 'unknown';
    };
}
