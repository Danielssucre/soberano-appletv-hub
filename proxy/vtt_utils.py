"""Utilidades puras de subtítulos (SRT/VTT). Sin I/O; probadas en test_vtt_utils.py."""
import re


def srt_to_vtt(srt_text):
    if srt_text.strip().startswith('WEBVTT'):
        return srt_text
    lines = srt_text.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    vtt = ["WEBVTT\n"]
    time_pat = re.compile(r'(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})')
    for line in lines:
        m = time_pat.search(line)
        if m:
            vtt.append(f"{m.group(1)}.{m.group(2)} --> {m.group(3)}.{m.group(4)}")
        else:
            vtt.append(line)
    return '\n'.join(vtt)


def parse_first_dialogue_time(vtt_text):
    for block in vtt_text.split('\n\n'):
        lines = block.strip().splitlines()
        for i, l in enumerate(lines):
            if '-->' in l:
                text_lines = [x for x in lines[i+1:] if not x.startswith('[') and not x.startswith('(')]
                if text_lines and any(c.isalnum() for c in ' '.join(text_lines)):
                    m = re.search(r'(\d{2}:)?(\d{2}):(\d{2})[,\.](\d{3})', l)
                    if m:
                        hrs = int(m.group(1)[:-1]) if m.group(1) else 0
                        mins = int(m.group(2))
                        secs = int(m.group(3))
                        ms = int(m.group(4))
                        return hrs * 3600 + mins * 60 + secs + ms / 1000.0
    return None


def shift_vtt_content(vtt_text, offset_sec):
    def shift_match(match):
        def to_sec(h, m, s, ms):
            hrs = int(h[:-1]) if h else 0
            return hrs * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0
        def to_str(total_sec):
            total_sec = max(0.0, total_sec)
            hrs = int(total_sec // 3600)
            rem = total_sec % 3600
            mins = int(rem // 60)
            secs = int(rem % 60)
            ms = int(round((rem - int(rem)) * 1000))
            if hrs > 0:
                return f'{hrs:02d}:{mins:02d}:{secs:02d}.{ms:03d}'
            return f'{mins:02d}:{secs:02d}.{ms:03d}'

        s_h, s_m, s_s, s_ms = match.group(1), match.group(2), match.group(3), match.group(4)
        e_h, e_m, e_s, e_ms = match.group(5), match.group(6), match.group(7), match.group(8)

        start_s = to_sec(s_h, s_m, s_s, s_ms) + offset_sec
        end_s = to_sec(e_h, e_m, e_s, e_ms) + offset_sec
        return f'{to_str(start_s)} --> {to_str(end_s)}'

    pattern = r'(\d{2}:)?(\d{2}):(\d{2})[,\.](\d{3})\s*-->\s*(\d{2}:)?(\d{2}):(\d{2})[,\.](\d{3})'
    shifted = re.sub(pattern, shift_match, vtt_text)
    if 'X-TIMESTAMP-MAP' not in shifted:
        shifted = 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n' + shifted.replace('WEBVTT\n', '').replace('WEBVTT\r\n', '').strip()
    return shifted
