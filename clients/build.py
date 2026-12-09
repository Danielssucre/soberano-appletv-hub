#!/usr/bin/env python3
"""Construye los clientes de Panteón Streaming desde clients/.

Fuentes:
  clients/shared/   código común (head, estilos, body, JS por secciones)
  clients/tv/       solo LG webOS (control remoto, SDK webOS)
  clients/mobile/   solo iPad / iPhone / navegador (AirPlay, táctil, pantallas pequeñas)

Salidas (archivos únicos autocontenidos, se versionan):
  tv      -> tv_webos/app/index.html   (app de la TV)
  mobile  -> clients/dist/mobile.html  (se sirve como /ipad desde la TV y desde el Mac)

Bloques condicionales dentro de cualquier fuente (las líneas marcador no salen en el build):
  HTML:   <!-- @only tv -->  ...  <!-- @end-only -->
  CSS/JS: /* @only mobile */ ...  /* @end-only */

Uso:  python3 clients/build.py           construye ambos
      python3 clients/build.py --check   falla si alguna salida versionada no coincide con las fuentes
"""
import glob
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ONLY_RE = re.compile(r'@only\s+([a-z, ]+?)\s*(?:-->|\*/)')
END_RE = re.compile(r'@end-only')


def read(rel):
    with open(os.path.join(HERE, rel), encoding='utf-8') as f:
        return f.read()


def expand(patterns):
    out = []
    for p in patterns:
        hits = sorted(glob.glob(os.path.join(HERE, p)))
        if not hits:
            raise SystemExit('build: el patrón %r no encontró archivos' % p)
        out.extend(os.path.relpath(h, HERE) for h in hits)
    return out


def filter_target(text, target, origin):
    lines = text.split('\n')
    keep, stack = [], []
    for n, line in enumerate(lines, 1):
        m = ONLY_RE.search(line)
        if m:
            stack.append({t.strip() for t in m.group(1).split(',') if t.strip()})
            continue
        if END_RE.search(line):
            if not stack:
                raise SystemExit('build: @end-only sin @only en %s:%d' % (origin, n))
            stack.pop()
            continue
        if all(target in s for s in stack):
            keep.append(line)
    if stack:
        raise SystemExit('build: @only sin cerrar en %s' % origin)
    return '\n'.join(keep)


def section(target, patterns, by_basename=False):
    files = expand(patterns)
    if by_basename:
        # Los módulos de shared/, tv/ y mobile/ se intercalan por su prefijo numérico (000-, 020-, 071-...).
        names = [os.path.basename(f) for f in files]
        dup = {n for n in names if names.count(n) > 1}
        if dup:
            raise SystemExit('build: módulos JS con el mismo nombre: %s' % ', '.join(sorted(dup)))
        files.sort(key=os.path.basename)
    return ''.join(filter_target(read(rel), target, rel) for rel in files)


def build(target, spec):
    return (section(target, spec['head'])
            + '    <style>\n' + section(target, spec['css']) + '    </style>\n'
            + section(target, spec['body'])
            + '    <script>\n' + section(target, spec['js'], by_basename=True) + '    </script>\n'
            + section(target, spec['tail']))


def main(argv):
    targets = json.loads(read('targets.json'))
    check = '--check' in argv
    bad = []
    for name, spec in targets.items():
        html = build(name, spec)
        out = os.path.join(ROOT, spec['out'])
        if check:
            try:
                with open(out, encoding='utf-8') as f:
                    current = f.read()
            except FileNotFoundError:
                current = None
            if current != html:
                bad.append(spec['out'])
            continue
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'w', encoding='utf-8') as f:
            f.write(html)
        print('%-7s -> %s (%d KB)' % (name, spec['out'], len(html.encode('utf-8')) // 1024))
    if bad:
        print('build --check: desactualizado: %s (corre python3 clients/build.py)' % ', '.join(bad))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
