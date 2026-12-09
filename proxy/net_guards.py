"""
SOBERANO NET GUARDS (proxy 9099) — defensas de red del proxy HTTP/HLS/DLNA.

  - check_request():   solo atiende clientes de la LAN/loopback con Host y Origin confiables
                       (frena páginas web externas, DNS rebinding y accesos desde internet).
  - install_guarded_opener(): TODO urllib.request.urlopen del proceso queda restringido a
                       http/https (sin file://, ftp://, data://) y a destinos que no sean
                       loopback / link-local / multicast / reservados (ni tampoco en redirecciones).
  - read_limited_body(): lectura del cuerpo POST con tope de tamaño.
  - is_lan_callback():  los CALLBACK de UPnP GENA solo pueden ser IPs de la LAN.

Variables de entorno:
  SOBERANO_GUARD=off                    desactiva check_request() (kill-switch de diagnóstico)
  SOBERANO_ALLOWED_HOSTS=a,b            nombres DNS extra confiables para Host/Origin (ej. mac.lan)
  SOBERANO_ALLOWED_HOST_SUFFIXES=.x.y   sufijos DNS extra confiables (ej. .trycloudflare.com si
                                        expones el proxy con un túnel; ojo: eso lo abre a internet)
  SOBERANO_BLOCK_LAN_FETCH=1            además bloquea que el proxy descargue desde IPs privadas de la LAN
"""
import http.client
import ipaddress
import os
import socket
import urllib.error
import urllib.parse
import urllib.request

GUARD_ENABLED = os.environ.get('SOBERANO_GUARD', '').lower() != 'off'
BLOCK_LAN_FETCH = os.environ.get('SOBERANO_BLOCK_LAN_FETCH', '') == '1'

_EXTRA_HOSTS = {h.strip().lower() for h in os.environ.get('SOBERANO_ALLOWED_HOSTS', '').split(',') if h.strip()}
_EXTRA_SUFFIXES = tuple(s.strip().lower() for s in os.environ.get('SOBERANO_ALLOWED_HOST_SUFFIXES', '').split(',') if s.strip())

_CGNAT = ipaddress.ip_network('100.64.0.0/10')       # CGNAT / Tailscale
_FAKE_IP = ipaddress.ip_network('198.18.0.0/15')     # DNS "fake-ip" de Clash/Surge: se trata como público


def _strip(addr):
    s = str(addr or '').strip()
    if s.startswith('[') and s.endswith(']'):
        s = s[1:-1]
    return s.split('%', 1)[0]


def _parse_ip(addr):
    try:
        ip = ipaddress.ip_address(_strip(addr))
    except ValueError:
        return None
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip


def is_non_public_ip(addr):
    """True si es loopback, privada, link-local, CGNAT, multicast o reservada. False si es pública o no es una IP."""
    ip = _parse_ip(addr)
    if ip is None:
        return False
    if ip.version == 4 and ip in _FAKE_IP:
        return False
    return bool(
        ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
        or ip.is_reserved or ip.is_unspecified or (ip.version == 4 and ip in _CGNAT)
    )


def is_blocked_destination(addr):
    """Destinos a los que el proxy NO debe conectarse en nombre de un cliente."""
    ip = _parse_ip(addr)
    if ip is None:
        return True  # fail-closed: lo que getaddrinfo devuelva y no sea IP válida
    if ip.version == 4 and ip.packed[0] == 0:
        return True  # 0.0.0.0/8
    if ip.is_loopback or ip.is_unspecified or ip.is_link_local or ip.is_multicast or ip.is_reserved:
        return True
    if BLOCK_LAN_FETCH and ip.is_private and not (ip.version == 4 and ip in _FAKE_IP):
        return True
    return False


def _is_trusted_hostname(hostname):
    h = _strip(hostname).lower()
    if not h:
        return False
    if h == 'localhost' or h.endswith('.localhost') or h.endswith('.local'):
        return True
    if _parse_ip(h) is not None:
        return True  # un literal IP no puede ser DNS rebinding
    if h in _EXTRA_HOSTS:
        return True
    return bool(_EXTRA_SUFFIXES) and h.endswith(_EXTRA_SUFFIXES)


def check_request(client_ip, headers):
    """Devuelve (ok, motivo). `headers` es el objeto de cabeceras de BaseHTTPRequestHandler."""
    if not GUARD_ENABLED:
        return True, ''

    # 1. Solo clientes de la LAN / loopback (el proxy escucha en 0.0.0.0).
    ip = _parse_ip(client_ip)
    if ip is None or not is_non_public_ip(client_ip):
        return False, 'client-ip'

    # 2. Host: bloquea DNS rebinding (nombres DNS desconocidos apuntando a la LAN).
    host_hdr = headers.get('Host')
    if host_hdr:
        try:
            hostname = urllib.parse.urlsplit('//' + host_hdr).hostname or ''
        except ValueError:
            return False, 'host'
        if not _is_trusted_hostname(hostname):
            return False, 'host'

    # 3. Origin: un sitio web externo no puede leer ni disparar acciones vía navegador.
    origin = headers.get('Origin')
    origin_trusted = False
    if origin is not None and origin != 'null':
        try:
            ou = urllib.parse.urlsplit(origin)
            ohost = ou.hostname or ''
        except ValueError:
            return False, 'origin'
        if ou.scheme in ('http', 'https'):
            if not _is_trusted_hostname(ohost):
                return False, 'origin'
        # esquemas no web (file://, app://, capacitor://) no los puede falsificar una página
        origin_trusted = True

    # 4. Sec-Fetch-Site: <img>, navegación y fetch entre sitios sin Origin de confianza.
    sfs = (headers.get('Sec-Fetch-Site') or '').lower()
    if sfs == 'cross-site' and not origin_trusted:
        return False, 'cross-site'

    return True, ''


# ---------------------------------------------------------------------------
# Salidas HTTP (urllib): solo http/https y destinos permitidos
# ---------------------------------------------------------------------------

def assert_allowed_destination(hostname, port):
    if not hostname:
        raise urllib.error.URLError('URL sin host')
    try:
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror as e:
        raise urllib.error.URLError(e)
    if not infos:
        raise urllib.error.URLError('Sin resolución DNS')
    for info in infos:
        if is_blocked_destination(info[4][0]):
            raise urllib.error.URLError('Destino bloqueado por política de red del proxy')


def _check_request_destination(req):
    u = urllib.parse.urlsplit(req.full_url)  # URL original (no el proxy configurado, si lo hubiera)
    port = u.port or (443 if u.scheme == 'https' else 80)
    assert_allowed_destination(u.hostname, port)


def _guarded_create_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
    """Resuelve UNA sola vez, valida TODAS las direcciones y conecta solo a ellas (sin segunda resolución).
    Así un DNS que responde distinto entre la comprobación y la conexión (DNS rebinding) no puede colar un destino local."""
    host, port = address
    host = str(host).strip('[]')
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as e:
        raise urllib.error.URLError(e)
    if not infos:
        raise urllib.error.URLError('Sin resolución DNS')
    for info in infos:
        if is_blocked_destination(info[4][0]):
            raise urllib.error.URLError('Destino bloqueado por política de red del proxy')
    last_err = None
    for family, socktype, proto, _canon, sockaddr in infos:
        sock = None
        try:
            sock = socket.socket(family, socktype, proto)
            if isinstance(timeout, (int, float)) and not isinstance(timeout, bool):
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as e:
            last_err = e
            if sock is not None:
                sock.close()
    raise last_err if last_err else OSError('No se pudo conectar')


class _GuardedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _guarded_create_connection


class _GuardedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _guarded_create_connection  # el SNI/verificación TLS siguen usando el nombre de host original


class _GuardedHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        _check_request_destination(req)  # pre-chequeo (error temprano y claro); la garantía real está en la conexión
        # Con un proxy del sistema configurado la conexión va al proxy (que puede ser local): no se aplica el guardado de conexión
        return self.do_open(http.client.HTTPConnection if req.has_proxy() else _GuardedHTTPConnection, req)


class _GuardedHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        _check_request_destination(req)
        return self.do_open(http.client.HTTPSConnection if req.has_proxy() else _GuardedHTTPSConnection, req, context=self._context)


def build_guarded_opener():
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler(),
        _GuardedHTTPHandler(),
        _GuardedHTTPSHandler(),
        urllib.request.HTTPRedirectHandler(),   # las redirecciones vuelven a pasar por los handlers de arriba
        urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(),
        urllib.request.UnknownHandler(),        # file:, ftp:, data: -> URLError('unknown url type')
    ):
        opener.add_handler(handler)
    return opener


def install_guarded_opener():
    urllib.request.install_opener(build_guarded_opener())


def install_urllib3_guard():
    """urllib3 (PoolManager de upstream_fetch) resuelve y conecta con util.connection.create_connection:
    se envuelve para aplicar la misma política de destinos, también en sus redirecciones."""
    try:
        import urllib3.util.connection as u3conn
    except Exception:
        return False
    if getattr(u3conn.create_connection, '_soberano_guarded', False):
        return True
    original = u3conn.create_connection

    def guarded_create_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, socket_options=None):
        # Misma garantía que urllib: una sola resolución, todas las direcciones validadas, conexión solo a ellas
        sock = _guarded_create_connection(address, timeout, source_address)
        for opt in (socket_options or []):
            sock.setsockopt(*opt)
        return sock

    guarded_create_connection._soberano_guarded = True
    u3conn.create_connection = guarded_create_connection
    return True


# ---------------------------------------------------------------------------
# Utilidades de entrada
# ---------------------------------------------------------------------------

class BodyTooLarge(Exception):
    pass


def read_limited_body(handler, limit):
    """Lee el cuerpo POST con tope. Lanza ValueError si Content-Length es inválido y BodyTooLarge si excede."""
    raw = handler.headers.get('Content-Length', '0') or '0'
    try:
        length = int(raw)
    except ValueError:
        raise ValueError('Content-Length inválido')
    if length < 0:
        raise ValueError('Content-Length inválido')
    if length > limit:
        raise BodyTooLarge(length)
    return handler.rfile.read(length) if length else b''


def is_safe_redirect_target(url):
    """Destino válido para el 302 de respaldo: solo http/https y, si es una IP literal, que no sea loopback/link-local/reservada.
    (Antes se redirigía al cliente a cualquier URL, incluidas file:// o servicios locales.)"""
    try:
        u = urllib.parse.urlsplit(str(url))
    except ValueError:
        return False
    if u.scheme not in ('http', 'https') or not u.hostname:
        return False
    ip = _parse_ip(u.hostname)
    if ip is not None and is_blocked_destination(u.hostname):
        return False
    return u.hostname.lower() not in ('localhost',) and not u.hostname.lower().endswith('.localhost')


def is_lan_callback(url):
    """CALLBACK de UPnP GENA: solo http://<IP privada de la LAN>[:puerto]/..."""
    try:
        u = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    if u.scheme != 'http' or not u.hostname:
        return False
    ip = _parse_ip(u.hostname)
    if ip is None:
        return False
    return bool(ip.is_private and not (ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast))
