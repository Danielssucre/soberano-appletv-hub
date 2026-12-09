"""Pruebas del build de interfaces (TV e iPad/móvil).  python3 -m unittest discover -s clients -p "test_*.py" """
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import build  # noqa: E402

TARGETS = json.loads(open(os.path.join(HERE, 'targets.json'), encoding='utf-8').read())


def built(name):
    return build.build(name, TARGETS[name])


class BuildTest(unittest.TestCase):
    def test_salidas_versionadas_al_dia(self):
        self.assertEqual(build.main(['--check']), 0, 'corre: python3 clients/build.py')

    def test_tv_sin_codigo_de_ipad(self):
        tv = built('tv')
        self.assertNotIn('id="btnAirPlay"', tv)
        self.assertNotIn('id="btnFullscreenIos"', tv)
        self.assertNotIn('apple-touch-icon', tv)
        self.assertIn('webOSTV.js', tv)
        self.assertIn('function initAirPlay() {}', tv)  # no-op para llamadas compartidas
        self.assertNotIn('@only', tv)

    def test_movil_sin_sdk_de_webos(self):
        mobile = built('mobile')
        self.assertNotIn('webOSTV.js', mobile)
        self.assertIn('id="btnAirPlay"', mobile)
        self.assertIn('apple-touch-icon', mobile)
        self.assertRegex(mobile, r'function initAirPlay\(\) \{\n')
        self.assertNotIn('@only', mobile)

    def test_cada_funcion_de_plataforma_definida_una_vez(self):
        for name in TARGETS:
            html = built(name)
            for fn in ('initAirPlay', 'triggerAirPlay', 'initMobilePlayerTouchGestures', 'initScrubberTouchSupport',
                       'syncAirPlayHlsSubtitleManifest', 'scheduleAirPlaySubtitleRebind'):
                self.assertEqual(len(re.findall(r'function %s\(' % fn, html)), 1, (name, fn))

    def test_modulos_js_con_prefijo_de_tres_digitos(self):
        for sub in ('shared/js', 'tv/js', 'mobile/js'):
            for f in os.listdir(os.path.join(HERE, sub)):
                self.assertRegex(f, r'^\d{3}-[a-z0-9-]+\.js$', sub + '/' + f)

    def test_marcador_sin_cerrar_falla(self):
        with self.assertRaises(SystemExit):
            build.filter_target('a\n/* @only tv */\nb\n', 'tv', 'x')
        self.assertEqual(build.filter_target('a\n<!-- @only mobile -->\nb\n<!-- @end-only -->\nc', 'tv', 'x'), 'a\nc')

    @unittest.skipUnless(shutil.which('node'), 'node no disponible')
    def test_scripts_de_ambas_salidas_compilan(self):
        for name in TARGETS:
            scripts = re.findall(r'<script[^>]*>([\s\S]*?)</script>', built(name))
            with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False, encoding='utf-8') as f:
                f.write('\n;\n'.join('(function(){\n%s\n})' % s for s in scripts if s.strip()))
                path = f.name
            try:
                r = subprocess.run(['node', '--check', path], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, name + ': ' + r.stderr[:500])
            finally:
                os.unlink(path)


if __name__ == '__main__':
    unittest.main()
