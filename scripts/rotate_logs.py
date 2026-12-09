#!/usr/bin/env python3
"""Rota los logs de Soberano SIN reiniciar los servicios: copia comprimida + truncado. Conserva 3 generaciones (.1.gz .. .3.gz).

Umbral por defecto 20 MB (SOBERANO_LOG_MAX_BYTES). Lo ejecuta cada hora el LaunchAgent com.soberano.logrotate con el mismo python3 de
Homebrew que usan los servicios (el /bin/bash de launchd no tiene permiso para leer ~/Downloads ni ~/Desktop: "Operation not permitted").
Los servicios escriben sus logs en modo append, así que truncar es seguro: siguen escribiendo desde el inicio del archivo.
Para pruebas: SOBERANO_LOG_FILES="/ruta/a.log:/ruta/b.log"
"""
import gzip
import os
import shutil
import sys
import time

KEEP = 3
HOME = os.path.expanduser('~')
DEFAULT_LOGS = [
    '/tmp/soberano_daemon.log',
    '/tmp/soberano_requests.log',
    '/tmp/com.soberano.animevault.stdout.log',
    '/tmp/com.soberano.animevault.stderr.log',
    os.path.join(HOME, 'Desktop/AnimeVault/sub_aligner/logs/daemon_stdout.log'),
    os.path.join(HOME, 'Desktop/AnimeVault/sub_aligner/logs/daemon_stderr.log'),
]


def rotate(path, max_bytes, keep=KEEP):
    """Rota `path` si pesa >= max_bytes. Devuelve el tamaño original o None si no hizo nada."""
    try:
        size = os.stat(path).st_size
    except FileNotFoundError:
        return None
    if size < max_bytes:
        return None
    for i in range(keep, 1, -1):
        src, dst = '%s.%d.gz' % (path, i - 1), '%s.%d.gz' % (path, i)
        if os.path.exists(src):
            os.replace(src, dst)
    with open(path, 'rb') as fin, gzip.open(path + '.1.gz', 'wb', compresslevel=6) as fout:
        shutil.copyfileobj(fin, fout)
    with open(path, 'r+b') as f:
        f.truncate(0)
    return size


def main():
    max_bytes = int(os.environ.get('SOBERANO_LOG_MAX_BYTES', str(20 * 1024 * 1024)))
    override = os.environ.get('SOBERANO_LOG_FILES')
    logs = [p for p in override.split(':') if p] if override else DEFAULT_LOGS
    rc = 0
    for path in logs:
        try:
            size = rotate(path, max_bytes)
            if size is not None:
                print('[%s] rotado %s (%d bytes -> %d comprimidos)' % (time.strftime('%F %T'), path, size, os.stat(path + '.1.gz').st_size), flush=True)
        except Exception as e:  # un log que falla no debe impedir rotar los demás
            print('[%s] ERROR rotando %s: %r' % (time.strftime('%F %T'), path, e), flush=True)
            rc = 1
    return rc


if __name__ == '__main__':
    sys.exit(main())
