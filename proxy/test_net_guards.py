import http.server
import io
import threading
import unittest
import urllib.error
import urllib.request

import net_guards


class _Headers(dict):
    def get(self, key, default=None):
        for k, v in self.items():
            if k.lower() == key.lower():
                return v
        return default


class IpPolicyTests(unittest.TestCase):
    def test_non_public(self):
        for ip in ['127.0.0.1', '10.1.2.3', '192.168.128.2', '172.16.0.1', '169.254.169.254', '100.64.0.1',
                   '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '[::1]', 'fe80::1%en0']:
            self.assertTrue(net_guards.is_non_public_ip(ip), ip)

    def test_public_and_not_ip(self):
        for ip in ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', 'example.com', '', '198.18.0.5']:
            self.assertFalse(net_guards.is_non_public_ip(ip), ip)

    def test_blocked_destination(self):
        for ip in ['127.0.0.1', '127.0.0.2', '0.0.0.0', '0.1.2.3', '169.254.169.254', '::1', 'fe80::1', '224.0.0.1', '::ffff:127.0.0.1']:
            self.assertTrue(net_guards.is_blocked_destination(ip), ip)
        for ip in ['8.8.8.8', '192.168.1.50', '10.0.0.7', '198.18.0.5']:
            self.assertFalse(net_guards.is_blocked_destination(ip), ip)


class CheckRequestTests(unittest.TestCase):
    def ok(self, ip, **h):
        return net_guards.check_request(ip, _Headers(h))

    def test_allowed(self):
        self.assertEqual(self.ok('192.168.1.20', Host='192.168.1.10:9099'), (True, ''))
        self.assertEqual(self.ok('::ffff:192.168.1.20', Host='192.168.1.10:9099'), (True, ''))
        self.assertEqual(self.ok('127.0.0.1', Host='localhost:9099'), (True, ''))
        self.assertEqual(self.ok('127.0.0.1'), (True, ''))
        self.assertEqual(self.ok('192.168.1.20', Host='192.168.1.10:9099', Origin='http://192.168.1.10:9099',
                                 **{'Sec-Fetch-Site': 'cross-site'}), (True, ''))
        self.assertEqual(self.ok('192.168.1.20', Host='192.168.1.10:9099', Origin='null'), (True, ''))  # webOS file://

    def test_blocked(self):
        self.assertFalse(self.ok('8.8.8.8', Host='192.168.1.10:9099')[0])                      # IP pública
        self.assertFalse(self.ok('192.168.1.20', Host='evil.example.com:9099')[0])            # DNS rebinding
        self.assertFalse(self.ok('127.0.0.1', Host='127.0.0.1:9099', Origin='https://evil.com')[0])
        self.assertFalse(self.ok('127.0.0.1', Host='127.0.0.1:9099', **{'Sec-Fetch-Site': 'cross-site'})[0])
        self.assertFalse(self.ok('192.168.1.20', Host='192.168.1.10:9099', Origin='null', **{'Sec-Fetch-Site': 'cross-site'})[0])
        self.assertFalse(self.ok('127.0.0.1', Host='abc.trycloudflare.com')[0])               # túnel: requiere variable de entorno


class CallbackAndBodyTests(unittest.TestCase):
    def test_lan_callback(self):
        self.assertTrue(net_guards.is_lan_callback('http://192.168.128.5:1234/evt'))
        self.assertFalse(net_guards.is_lan_callback('http://127.0.0.1:8088/x'))
        self.assertFalse(net_guards.is_lan_callback('http://8.8.8.8/x'))
        self.assertFalse(net_guards.is_lan_callback('http://evil.com/x'))
        self.assertFalse(net_guards.is_lan_callback('file:///etc/passwd'))
        self.assertFalse(net_guards.is_lan_callback('https://192.168.1.5/x'))

    def _h(self, length, data=b''):
        return type('H', (), {'headers': _Headers({'Content-Length': length}), 'rfile': io.BytesIO(data)})()

    def test_body_limit(self):
        self.assertEqual(net_guards.read_limited_body(self._h('5', b'hello'), 10), b'hello')
        self.assertEqual(net_guards.read_limited_body(self._h('0'), 10), b'')
        with self.assertRaises(net_guards.BodyTooLarge):
            net_guards.read_limited_body(self._h('11', b'x' * 11), 10)
        for bad in ('abc', '-1'):
            with self.assertRaises(ValueError):
                net_guards.read_limited_body(self._h(bad), 10)


class OutboundTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hits = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(inner):
                cls.hits.append(inner.path)
                inner.send_response(200)
                inner.send_header('Content-Length', '6')
                inner.end_headers()
                inner.wfile.write(b'secret')

            def log_message(inner, *a):
                pass

        cls.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.opener = net_guards.build_guarded_opener()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def test_control_plain_urlopen_reaches_loopback(self):
        with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/control') as r:
            self.assertEqual(r.read(), b'secret')

    def test_blocks_loopback_and_localhost(self):
        before = len(self.hits)
        for url in (f'http://127.0.0.1:{self.port}/a', f'http://localhost:{self.port}/b', f'http://[::1]:{self.port}/c',
                    f'http://2130706433:{self.port}/d', 'http://169.254.169.254/latest'):
            with self.assertRaises(urllib.error.URLError, msg=url):
                self.opener.open(url, timeout=3)
        self.assertEqual(len(self.hits), before, 'el servidor local nunca debió recibir la petición')

    def test_blocks_non_http_schemes(self):
        for url in ('file:///etc/hosts', 'ftp://example.com/x', 'data:text/plain;base64,aGk='):
            with self.assertRaises(urllib.error.URLError, msg=url):
                self.opener.open(url, timeout=3)

    def test_redirect_hops_are_rechecked(self):
        # primer salto permitido (simulado), segundo salto a 127.0.0.2 debe bloquearse
        original = net_guards.is_blocked_destination
        net_guards.is_blocked_destination = lambda a: str(a) != '127.0.0.1'
        try:
            class R(http.server.BaseHTTPRequestHandler):
                def do_GET(inner):
                    inner.send_response(302)
                    inner.send_header('Location', 'http://127.0.0.2:9/x')
                    inner.send_header('Content-Length', '0')
                    inner.end_headers()

                def log_message(inner, *a):
                    pass
            srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), R)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            try:
                with self.assertRaises(urllib.error.URLError):
                    self.opener.open(f'http://127.0.0.1:{srv.server_address[1]}/', timeout=3)
            finally:
                srv.shutdown()
        finally:
            net_guards.is_blocked_destination = original

    def test_urllib3_guard(self):
        import urllib3
        self.assertTrue(net_guards.install_urllib3_guard())
        before = len(self.hits)
        pool = urllib3.PoolManager(retries=False)
        with self.assertRaises(Exception):
            pool.request('GET', f'http://127.0.0.1:{self.port}/u3', timeout=3)
        self.assertEqual(len(self.hits), before)


class RebindingAndRedirectTests(unittest.TestCase):
    """DNS rebinding: el pre-chequeo ve una IP pública y la conexión recibiría una local. Con conexión fijada no hay segunda resolución."""

    @classmethod
    def setUpClass(cls):
        cls.hits = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(inner):
                cls.hits.append(inner.path)
                inner.send_response(200)
                inner.send_header('Content-Length', '2')
                inner.end_headers()
                inner.wfile.write(b'ok')

            def log_message(inner, *a):
                pass

        cls.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.opener = net_guards.build_guarded_opener()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def test_rebinding_is_blocked_at_connect_time(self):
        import socket as _socket
        calls = []
        real = _socket.getaddrinfo

        def fake(host, port, *a, **k):
            if host != 'rebind.test':
                return real(host, port, *a, **k)
            calls.append(host)
            ip = '93.184.216.34' if len(calls) == 1 else '127.0.0.1'   # 1ª resolución: pública; 2ª: loopback
            return [(_socket.AF_INET, _socket.SOCK_STREAM, 6, '', (ip, port))]

        before = len(self.hits)
        _socket.getaddrinfo = fake
        try:
            with self.assertRaises(urllib.error.URLError):
                self.opener.open(f'http://rebind.test:{self.port}/', timeout=3)
        finally:
            _socket.getaddrinfo = real
        self.assertEqual(len(self.hits), before, 'el servidor local nunca debió recibir la petición')

    def test_guarded_connection_still_works_for_allowed_destinations(self):
        original = net_guards.is_blocked_destination
        net_guards.is_blocked_destination = lambda a: False  # simula un destino permitido (en la práctica: IP pública)
        try:
            with self.opener.open(f'http://127.0.0.1:{self.port}/permitido', timeout=3) as r:
                self.assertEqual(r.read(), b'ok')
        finally:
            net_guards.is_blocked_destination = original
        self.assertIn('/permitido', self.hits)

    def test_safe_redirect_target(self):
        for ok in ('https://cdn.example.com/x.m3u8', 'http://8.8.8.8/a', 'http://192.168.1.5:9097/hls/x'):
            self.assertTrue(net_guards.is_safe_redirect_target(ok), ok)
        for bad in ('file:///etc/hosts', 'ftp://example.com/x', 'javascript:alert(1)', 'http://127.0.0.1:9097/x', 'http://localhost/x',
                    'http://[::1]/x', 'http://169.254.169.254/latest', 'http://0.0.0.0/', '//example.com/x', '', 'garbage'):
            self.assertFalse(net_guards.is_safe_redirect_target(bad), bad)


if __name__ == '__main__':
    unittest.main()
