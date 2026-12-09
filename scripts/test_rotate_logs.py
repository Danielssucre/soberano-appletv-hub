import gzip
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import rotate_logs


class RotateTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='soberano-rot-')
        self.log = os.path.join(self.dir, 'a.log')

    def _write(self, n, tag='x'):
        with open(self.log, 'ab') as f:
            for i in range(n):
                f.write(('%s linea %d ' % (tag, i) + 'y' * 60 + '\n').encode())

    def test_no_rota_bajo_el_umbral(self):
        self._write(10)
        self.assertIsNone(rotate_logs.rotate(self.log, 10 ** 9))
        self.assertFalse(os.path.exists(self.log + '.1.gz'))

    def test_rota_conserva_contenido_y_trunca(self):
        self._write(5000)
        size = os.stat(self.log).st_size
        self.assertEqual(rotate_logs.rotate(self.log, 1000), size)
        self.assertEqual(os.stat(self.log).st_size, 0)
        with gzip.open(self.log + '.1.gz', 'rb') as f:
            self.assertEqual(len(f.read().splitlines()), 5000)

    def test_el_escritor_en_append_sigue_escribiendo_desde_el_inicio(self):
        writer = open(self.log, 'ab', buffering=0)   # como launchd: abierto en modo append
        try:
            writer.write(b'a' * 5000)
            rotate_logs.rotate(self.log, 1000)
            writer.write(b'despues\n')
            self.assertEqual(os.stat(self.log).st_size, len(b'despues\n'), 'sin huecos ni bytes nulos')
            with open(self.log, 'rb') as f:
                self.assertEqual(f.read(), b'despues\n')
        finally:
            writer.close()

    def test_generaciones_se_desplazan_y_se_limita_a_tres(self):
        for tanda in range(5):
            self._write(500, tag='t%d' % tanda)
            rotate_logs.rotate(self.log, 1000)
        names = sorted(n for n in os.listdir(self.dir))
        self.assertEqual(names, ['a.log', 'a.log.1.gz', 'a.log.2.gz', 'a.log.3.gz'])
        with gzip.open(self.log + '.1.gz', 'rb') as f:
            self.assertTrue(f.read().startswith(b't4 '), 'la más reciente es .1')
        with gzip.open(self.log + '.3.gz', 'rb') as f:
            self.assertTrue(f.read().startswith(b't2 '), 'la más antigua conservada es .3')

    def test_archivo_inexistente(self):
        self.assertIsNone(rotate_logs.rotate(os.path.join(self.dir, 'no-existe.log'), 10))


if __name__ == '__main__':
    unittest.main()
