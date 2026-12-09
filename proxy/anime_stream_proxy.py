#!/usr/bin/env python3
"""
Soberano Anime Stream Proxy (Zero-Disk Dynamic RAM Buffer)
Listens on 0.0.0.0:9099 (LAN/loopback clients only, see net_guards.py)
Streams HLS (.m3u8) manifests and video segments directly to Safari.
Pre-buffers upcoming video segments aggressively into RAM (0 bytes written to disk).

Features:
- 100% in-memory: 0 disk persistence.
- Continuous background prefetch worker that buffers ahead during playback AND during pause.
- Sliding memory window: bounded RAM cache (up to 600 MB) with smart eviction of watched segments.
- Exact segment duration tracking from #EXTINF manifests.
- Idempotent playlist serving: preserves RAM cache across playlist re-queries (NO cache clearing).
- Aggressive pause-mode: fills buffer to maxBufferLength at full 200 Mbps when paused.
- Accurate real-time stats endpoint (/stats) for the web UI.
- Native stream extraction: extracts direct .m3u8/.mp4 from iframes for browser-controlled buffering.
"""
import sys
import os
import re
import time
import json
import threading
import sqlite3
import urllib.request
import urllib.parse
import net_guards
# Toda salida HTTP del proceso (urllib y urllib3) queda limitada a http/https y a destinos permitidos.
net_guards.install_guarded_opener()
net_guards.install_urllib3_guard()
try:
    import urllib3 as _urllib3
    _urllib3.disable_warnings(_urllib3.exceptions.InsecureRequestWarning)
    UPSTREAM_POOL = _urllib3.PoolManager(
        num_pools=24,
        maxsize=16,
        block=False,
        retries=False,
    )
except Exception:
    UPSTREAM_POOL = None

def upstream_fetch(url, headers=None, timeout=6.0):
    """Fetch binary payload using persistent HTTP/1.1 Keep-Alive pool (urllib3), with urllib fallback."""
    hdrs = dict(headers or {})
    if UPSTREAM_POOL is not None:
        resp = UPSTREAM_POOL.request(
            "GET",
            url,
            headers=hdrs,
            timeout=timeout,
            preload_content=True,
            redirect=True,
        )
        return resp.status, resp.data, dict(resp.headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return getattr(r, "status", 200), r.read(), dict(r.headers)
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
import concurrent.futures
import gc
import subprocess
import logging
import soberano_dlna

logger = logging.getLogger("StreamProxy")
if not logger.handlers:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")

TMDB_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="TMDB_Worker")

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(PROJECT_ROOT, "data")
SUBTITLES_DIR = os.path.join(DATA_DIR, "subtitles")
WEB_DIR = os.path.join(PROJECT_ROOT, "web")
IOS_DIR = os.path.join(WEB_DIR, "ios")

PORT = int(os.environ.get("SOBERANO_PORT", "9099"))
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Referer': 'https://jkanime.net/'
}

AES_KEY_CACHE = {}
TMDB_STREAM_CACHE = {}
TMDB_STREAM_LOCK = threading.Lock()

def get_headers_for_url(target_url):
    hdrs = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
    }
    try:
        p = urllib.parse.urlparse(target_url)
        host = p.netloc.lower()
        if any(k in host for k in ('vixsrc', 'vix-content', 'boats', 'vix', 'animeunity')):
            hdrs['Referer'] = 'https://vixsrc.to/'
            hdrs['Origin'] = 'https://vixsrc.to'
        elif 'jkanime' in host or 'jk' in host:
            hdrs['Referer'] = 'https://jkanime.net/'
        elif p.scheme and p.netloc:
            hdrs['Referer'] = f"{p.scheme}://{p.netloc}/"
    except Exception:
        pass
    return hdrs


# 100% in-memory RAM cache configuration
CACHE_MAX_BYTES = 600 * 1024 * 1024  # 600 MB RAM budget
MAX_WORKERS = 8
PAUSE_MODE_BYTES = 400 * 1024 * 1024  # Reserve 400MB for pause-mode aggressive buffering

CACHE_LOCK = threading.Lock()
SINGLE_FLIGHT_REFRESH_LOCK = threading.Lock()
# MPEG-TS Alignment Constants (Consensus Certified: 188 Bytes)
TS_PACKET_SIZE = 188
TS_CHUNKS_PER_WRITE = 348  # 348 * 188 = 65,424 bytes (Perfect multiple of 188B)
CHUNK_SIZE = TS_CHUNKS_PER_WRITE * TS_PACKET_SIZE  # 65,424 bytes
NULL_PACKET = b'\x47\x1f\xff\x10' + (b'\xff' * 184)
NULL_BURST = NULL_PACKET * 32  # 6,016 bytes of standard MPEG-TS Null Packets (PID 0x1FFF)
RAM_CACHE = {}              # seg_url -> bytes
TOTAL_CACHE_BYTES = 0
CURRENT_SEGMENTS = []       # list of seg_url in playlist order
SEGMENT_DURATIONS = {}      # seg_url -> float (duration in seconds)
CURRENT_PLAY_INDEX = 0
ACTIVE_PLAYLIST_ID = ""     # canonical playlist identifier
MODIFIED_PLAYLIST_BYTES = b""
MODIFIED_PLAYLIST_TEMPLATE = ""
PLAYLIST_METADATA_CACHE = {}  # target_url -> (segs, durs, total_dur, virtual_size, m3u8_target)

# Pause mode state
PAUSE_MODE = False
PAUSE_EVENT = threading.Event()

WAKE_EVENT = threading.Event()
IS_PREFETCHING = False

def get_mirror_candidates(seg_url):
    """Return URL candidates prioritizing fast CDN mirrors over throttled nodes like cdn6."""
    candidates = []
    if 'ducvomes.com' in seg_url:
        if 'cdn6.ducvomes.com' in seg_url:
            candidates.append(seg_url.replace('cdn6.ducvomes.com', 'cdn2.ducvomes.com'))
            candidates.append(seg_url.replace('cdn6.ducvomes.com', 'cdn1.ducvomes.com'))
            candidates.append(seg_url.replace('cdn6.ducvomes.com', 'cdn3.ducvomes.com'))
        else:
            candidates.append(seg_url)
            for fast in ['cdn2', 'cdn1', 'cdn3']:
                alt = re.sub(r'cdn\d+\.ducvomes\.com', f'{fast}.ducvomes.com', seg_url)
                if alt not in candidates:
                    candidates.append(alt)
    else:
        candidates.append(seg_url)
    return candidates

PINNED_SEGMENTS = {}        # seg_url -> refcount (actively pinned by playing client threads)

def pin_segment_locked(seg_url):
    """Increment pin refcount (caller must hold CACHE_LOCK)."""
    if not seg_url:
        return
    PINNED_SEGMENTS[seg_url] = PINNED_SEGMENTS.get(seg_url, 0) + 1

def unpin_segment_locked(seg_url):
    """Decrement pin refcount and delete at 0 (caller must hold CACHE_LOCK)."""
    if not seg_url:
        return
    cnt = PINNED_SEGMENTS.get(seg_url, 0)
    if cnt <= 1:
        PINNED_SEGMENTS.pop(seg_url, None)
    else:
        PINNED_SEGMENTS[seg_url] = cnt - 1

DYNAMIC_STREAM_MAP = {}      # token_hash or url -> (slug, ep_num)
FRESH_RESOLVED_CACHE = {}    # (slug, ep_num) -> (m3u8_url, timestamp)

def get_request_scheme(headers):
    """Detect dynamic scheme (https vs http) under Cloudflare Tunnel or reverse proxies."""
    proto = headers.get('X-Forwarded-Proto')
    if proto:
        return proto.split(',')[0].strip().lower()
    cf_visitor = headers.get('CF-Visitor', '')
    if '"scheme":"https"' in cf_visitor:
        return 'https'
    if headers.get('X-Forwarded-Ssl', '').lower() in ('on', '1'):
        return 'https'
    if headers.get('Front-End-Https', '').lower() in ('on', '1'):
        return 'https'
    ref = headers.get('Referer', '')
    if ref.startswith('https://'):
        return 'https'
    host = headers.get('Host', '')
    if 'trycloudflare.com' in host:
        return 'https'
    return 'http'

def get_base_url(headers, default_port=PORT):
    scheme = get_request_scheme(headers)
    host = headers.get('Host', f'127.0.0.1:{default_port}')
    return f"{scheme}://{host}"

def extract_stream_from_html(html):
    """Robust extractor for HLS (.m3u8) or direct video (.mp4) stream from player HTML."""
    if not html:
        return None
    m = re.search(r'<source[^>]+src=["\'](https?://[^"\']+\.m3u8[^"\']*)["\']', html, re.I)
    if m: return m.group(1).replace(r'\/', '/')
    m = re.search(r'(?:url|file|src)\s*:\s*["\'](https?://[^"\']+\.m3u8[^"\']*)["\']', html, re.I)
    if m: return m.group(1).replace(r'\/', '/')
    m = re.search(r'["\'](https?://[^"\']+\.m3u8(?:\?[^"\']*)?)["\']', html, re.I)
    if m: return m.group(1).replace(r'\/', '/')
    m = re.search(r'https?://[^\s"\'<>]+\.m3u8(?:\?[^\s"\'<>]*)?', html, re.I)
    if m: return m.group(0).replace(r'\/', '/')
    m = re.search(r'(?:url|file|src)\s*:\s*["\'](https?://[^"\']+\.mp4[^"\']*)["\']', html, re.I)
    if m: return m.group(1).replace(r'\/', '/')
    m = re.search(r'url\s*:\s*["\'](https?://jkplayers\.com/stream/jkmedia/[^"\']+)["\']', html, re.I)
    if m: return m.group(1).replace(r'\/', '/')
    return None

def resolve_fresh_stream(slug, ep_num):
    """Dynamically scrape fresh live m3u8 for ANY slug and ep with failover (Desu -> Magi)."""
    if not slug:
        return None
    cache_key = (slug, int(ep_num))
    now = time.time()
    if cache_key in FRESH_RESOLVED_CACHE:
        cached_url, cached_t = FRESH_RESOLVED_CACHE[cache_key]
        if now - cached_t < 3600:
            return cached_url

    normalized_slug = slug
    if slug == 'mushoku':
        normalized_slug = 'mushoku-tensei-isekai-ittara-honki-dasu'
    elif slug == 'black_clover':
        normalized_slug = 'black-clover-tv'

    page_url = f'https://jkanime.net/{normalized_slug}/{ep_num}/'
    try:
        req = urllib.request.Request(page_url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=5).read().decode('utf-8', errors='ignore')
        videos = re.findall(r'video\[\d+\]\s*=\s*[\x22\x27]<iframe[^>]*src=[\x22\x27]([^\x22\x27]+)[\x22\x27]', html)
        sorted_videos = sorted(videos, key=lambda v: 0 if 'jkplayer/um?' in v else (1 if 'jkplayer/umv?' in v else 2))
        
        for embed_url in sorted_videos:
            if 'jkplayer' in embed_url:
                try:
                    req_emb = urllib.request.Request(embed_url, headers=HEADERS)
                    emb_html = urllib.request.urlopen(req_emb, timeout=4).read().decode('utf-8', errors='ignore')
                    extracted = extract_stream_from_html(emb_html)
                    if extracted:
                        FRESH_RESOLVED_CACHE[cache_key] = (extracted, now)
                        m_t = re.search(r'[?&]t=([a-f0-9]{32})', embed_url)
                        if m_t:
                            DYNAMIC_STREAM_MAP[m_t.group(1)] = (slug, int(ep_num))
                        DYNAMIC_STREAM_MAP[extracted] = (slug, int(ep_num))
                        return extracted
                except Exception:
                    continue
    except Exception as e:
        print(f"[RESOLVE] Error resolving fresh stream for {slug} ep {ep_num}: {e}")
    return None

def evict_from_cache(needed_bytes):
    """Cache Eviction protecting active pinned segments from being dropped:
    Tier 1: Watched segments of current stream (excluding PINNED_SEGMENTS).
    Tier 2: Orphan segments in RAM_CACHE not in current stream (excluding PINNED_SEGMENTS).
    Tier 3: Future segments beyond active prefetch window (excluding PINNED_SEGMENTS).
    Tier 4: Global FIFO fallback excluding PINNED_SEGMENTS.
    """
    global TOTAL_CACHE_BYTES, RAM_CACHE, PINNED_SEGMENTS
    if TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES:
        return True

    curr_segs_set = set(CURRENT_SEGMENTS)
    curr_idx = CURRENT_PLAY_INDEX

    # Tier 1: Watched segments of current stream
    watched = [s for s in CURRENT_SEGMENTS[:max(0, curr_idx - 2)] if s in RAM_CACHE and s not in PINNED_SEGMENTS]
    for s in watched:
        b = RAM_CACHE.pop(s, None)
        if b:
            TOTAL_CACHE_BYTES -= len(b)
        if TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES:
            return True

    # Tier 2: Orphan segments from previous episodes / switched playlists
    orphans = [s for s in list(RAM_CACHE.keys()) if s not in curr_segs_set and s not in PINNED_SEGMENTS]
    for s in orphans:
        b = RAM_CACHE.pop(s, None)
        if b:
            TOTAL_CACHE_BYTES -= len(b)
        if TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES:
            return True

    # Tier 3: Distant future segments
    distant = [s for s in CURRENT_SEGMENTS[curr_idx + 20:] if s in RAM_CACHE and s not in PINNED_SEGMENTS]
    for s in distant:
        b = RAM_CACHE.pop(s, None)
        if b:
            TOTAL_CACHE_BYTES -= len(b)
        if TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES:
            return True

    # Tier 4: Global arbitrary FIFO eviction
    all_keys = [s for s in list(RAM_CACHE.keys()) if s not in PINNED_SEGMENTS]
    for s in all_keys:
        b = RAM_CACHE.pop(s, None)
        if b:
            TOTAL_CACHE_BYTES -= len(b)
        if TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES:
            return True

    return (TOTAL_CACHE_BYTES + needed_bytes <= CACHE_MAX_BYTES)

def update_segments_with_fresh_token(seg_url, fresh_m3u8_url):
    """Update active segment URLs in place with fresh token query params."""
    global CURRENT_SEGMENTS
    m_fresh_q = urllib.parse.urlparse(fresh_m3u8_url).query
    if not m_fresh_q:
        return
    fresh_params = urllib.parse.parse_qs(m_fresh_q)
    new_t = fresh_params.get('t', [''])[0]
    new_e = fresh_params.get('e', [''])[0]
    if not new_t:
        return

    with CACHE_LOCK:
        updated = []
        for s in CURRENT_SEGMENTS:
            u_parsed = urllib.parse.urlparse(s)
            u_params = urllib.parse.parse_qs(u_parsed.query)
            if 't' in u_params:
                u_params['t'] = [new_t]
            if new_e and 'e' in u_params:
                u_params['e'] = [new_e]
            new_q = urllib.parse.urlencode(u_params, doseq=True)
            new_s = urllib.parse.urlunparse(u_parsed._replace(query=new_q))
            updated.append(new_s)
        CURRENT_SEGMENTS = updated

def download_one_segment(seg_url):
    """Download a single video segment into RAM_CACHE with mirror fallback, 3-tier eviction, and JIT 403 auto-healing."""
    global TOTAL_CACHE_BYTES
    with CACHE_LOCK:
        if seg_url in RAM_CACHE:
            return True

    candidates = get_mirror_candidates(seg_url)
    data = None
    got_403 = False

    for target in candidates:
        try:
            status_code, body_bytes, _ = upstream_fetch(target, headers=get_headers_for_url(target), timeout=6.0)
            if status_code in (200, 206) and body_bytes:
                data = body_bytes
                break
            if status_code in (401, 403, 410, 502):
                got_403 = True
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 410, 502):
                got_403 = True
            continue
        except Exception:
            continue

    # JIT Auto-healing on HTTP 403 / 401: re-scrape token under Single-Flight Mutex
    if not data and got_403:
        with SINGLE_FLIGHT_REFRESH_LOCK:
            fresh_url = get_fresh_stream_url(seg_url)
            if fresh_url:
                update_segments_with_fresh_token(seg_url, fresh_url)
                m_t = re.search(r'[?&]t=([a-f0-9]{32})', seg_url)
                fresh_t = re.search(r'[?&]t=([a-f0-9]{32})', fresh_url)
                if m_t and fresh_t:
                    renewed_url = seg_url.replace(m_t.group(1), fresh_t.group(1))
                    for target in get_mirror_candidates(renewed_url):
                        try:
                            st_c, body_b, _ = upstream_fetch(target, headers=get_headers_for_url(target), timeout=6.0)
                            if st_c in (200, 206) and body_b:
                                data = body_b
                                seg_url = renewed_url
                                break
                        except Exception:
                            continue

    if not data:
        return False

    with CACHE_LOCK:
        if seg_url in RAM_CACHE:
            return True
        # Perform 3-tier eviction
        can_fit = evict_from_cache(len(data))
        if can_fit or len(RAM_CACHE) == 0:
            RAM_CACHE[seg_url] = data
            TOTAL_CACHE_BYTES += len(data)
            return True
        return False

def prefetch_coordinator_worker():
    """Continuous sliding-window RAM prefetcher with exponential failure backoff (S6)."""
    global RAM_CACHE, TOTAL_CACHE_BYTES, CURRENT_SEGMENTS, CURRENT_PLAY_INDEX, IS_PREFETCHING
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS)
    state_lock = threading.Lock()
    in_flight = set()
    fail_backoff = {}  # seg_url -> (fail_count, next_retry_ts)

    while True:
        WAKE_EVENT.wait(timeout=0.5)
        WAKE_EVENT.clear()

        with CACHE_LOCK:
            segs = list(CURRENT_SEGMENTS)
            curr_idx = CURRENT_PLAY_INDEX
            cached_set = set(RAM_CACHE.keys())

        if not segs:
            IS_PREFETCHING = False
            continue

        now = time.monotonic()
        window_end = min(len(segs), curr_idx + 25)
        with state_lock:
            if len(fail_backoff) > 256:
                fail_backoff = {k: v for k, v in fail_backoff.items() if v[1] > now}
            needed_segs = [
                s for s in segs[curr_idx:window_end]
                if s not in cached_set
                and s not in in_flight
                and (s not in fail_backoff or (fail_backoff[s][0] < 5 and now >= fail_backoff[s][1]))
            ]
            active_count = len(in_flight)

        if not needed_segs:
            IS_PREFETCHING = (active_count > 0)
            continue

        IS_PREFETCHING = True
        for seg_url in needed_segs:
            with state_lock:
                if len(in_flight) >= MAX_WORKERS:
                    break
                in_flight.add(seg_url)

            def make_callback(url):
                def _cb(fut):
                    ok = False
                    try:
                        ok = bool(fut.result())
                    except Exception:
                        ok = False
                    with state_lock:
                        in_flight.discard(url)
                        if ok:
                            fail_backoff.pop(url, None)
                        else:
                            prev_cnt = fail_backoff.get(url, (0, 0.0))[0] + 1
                            delay = min(30.0, 1.5 * (2 ** (prev_cnt - 1)))
                            fail_backoff[url] = (prev_cnt, time.monotonic() + delay)
                    if ok:
                        WAKE_EVENT.set()
                return _cb

            fut = executor.submit(download_one_segment, seg_url)
            fut.add_done_callback(make_callback(seg_url))

def pause_mode_worker():
    """Aggressive pause-mode prefetch: fills RAM cache to PAUSE_MODE_BYTES at full 200 Mbps.
    When user pauses, downloads ALL remaining segments regardless of index, preserving buffer for when playback resumes."""
    global PAUSE_MODE, RAM_CACHE, TOTAL_CACHE_BYTES, CURRENT_SEGMENTS, CURRENT_PLAY_INDEX, IS_PREFETCHING
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS)
    in_flight = set()
    failed_counts = {}

    while True:
        PAUSE_EVENT.wait(timeout=0.5)
        PAUSE_EVENT.clear()

        with CACHE_LOCK:
            is_pause = PAUSE_MODE
            segs = list(CURRENT_SEGMENTS)
            curr_idx = CURRENT_PLAY_INDEX
            total_b = TOTAL_CACHE_BYTES
            cached_set = set(RAM_CACHE.keys())

        if not segs:
            continue

        if not is_pause:
            continue

        # PAUSE MODE: Fill buffer to max capacity
        IS_PREFETCHING = True
        target_bytes = PAUSE_MODE_BYTES

        if total_b >= target_bytes:
            continue

        bytes_needed = target_bytes - total_b
        with CACHE_LOCK:
            targets = [
                s for s in segs
                if s not in cached_set and s not in in_flight and failed_counts.get(s, 0) < 3
            ]

        if not targets:
            continue

        # Submit downloads in parallel
        slots_available = MAX_WORKERS - len(in_flight)
        to_submit = targets[:slots_available]

        for s in to_submit:
            in_flight.add(s)

            def make_callback_pause(seg_url):
                def _cb(fut):
                    in_flight.discard(seg_url)
                    try:
                        ok = fut.result()
                        if not ok:
                            failed_counts[seg_url] = failed_counts.get(seg_url, 0) + 1
                    except Exception:
                        failed_counts[seg_url] = failed_counts.get(seg_url, 0) + 1
                    PAUSE_EVENT.set()
                return _cb

            fut = executor.submit(download_one_segment, s)
            fut.add_done_callback(make_callback_pause(s))

# Start background workers
PREFETCH_THREAD = threading.Thread(target=prefetch_coordinator_worker, daemon=True)
PREFETCH_THREAD.start()

PAUSE_THREAD = threading.Thread(target=pause_mode_worker, daemon=True)
PAUSE_THREAD.start()

def fetch_fresh_jkplayer_url(anime_id, season_id, ep_num):
    """Dynamically scrape fresh live jkplayer URL if cached token has expired."""
    try:
        if 'black_clover' in anime_id or 'black-clover' in anime_id:
            if str(season_id) in ('2026', 's2', '2nd Season', '1'):
                page_url = f'https://jkanime.net/black-clover-2nd-season/{ep_num}/'
            elif str(season_id) in ('pelicula', 'movie', '2'):
                page_url = 'https://jkanime.net/black-clover-mahou-tei-no-ken/'
            else:
                page_url = f'https://jkanime.net/black-clover-tv/{ep_num}/'
        elif 'mushoku' in anime_id:
            page_url = f'https://jkanime.net/mushoku-tensei-isekai-ittara-honki-dasu/{ep_num}/'
        elif 'ninja' in anime_id or 'kamui' in anime_id or 'nikai' in anime_id:
            page_url = f'https://jkanime.net/ninja-kamui/{ep_num}/'
        elif 'virgin' in anime_id:
            page_url = 'https://jkanime.net/virgin-punk-clockwork-girl/1/'
        else:
            return None

        req = urllib.request.Request(page_url, headers=HEADERS)
        with urllib.request.urlopen(req, timeout=6) as resp:
            content = resp.read().decode('utf-8', errors='ignore')
        servers = re.findall(r'video\[\d+\]\s*=\s*[\x22\x27]<iframe[^>]*src=[\x22\x27]([^\x22\x27]+)[\x22\x27]', content)
        for srv in servers:
            if 'jkplayer' in srv:
                return srv
    except Exception:
        pass
    return None

TOKEN_TO_EPISODE = {}
FRESH_M3U8_CACHE = {}

def build_token_index():
    global TOKEN_TO_EPISODE
    try:
        lib = soberano_dlna.load_anime_library()
        for anime in lib:
            anime_id = anime.get('id', '')
            for season in anime.get('seasons', []):
                season_id = season.get('id', '')
                for ep in season.get('episodes', []):
                    ep_num = ep.get('episode', 1)
                    for srv in ep.get('servers', []):
                        url = srv.get('url', '')
                        m_t = re.search(r'[?&]t=([a-f0-9]{32})', url)
                        if m_t:
                            t_hash = m_t.group(1)
                            TOKEN_TO_EPISODE[t_hash] = (anime_id, str(season_id), int(ep_num))
    except Exception as e:
        print(f"[TOKEN_INDEX] Warning building index: {e}")

def get_fresh_stream_url(failed_url):
    """Attempt JIT resolution of fresh m3u8 stream URL using token index."""
    m_t = re.search(r'[?&]t=([a-f0-9]{32})', failed_url)
    if not m_t:
        return None
    t_hash = m_t.group(1)

    cached = FRESH_M3U8_CACHE.get(t_hash)
    if cached and time.time() - cached[1] < 7200:
        return cached[0]

    ep_info = TOKEN_TO_EPISODE.get(t_hash)
    if not ep_info:
        build_token_index()
        ep_info = TOKEN_TO_EPISODE.get(t_hash)

    if not ep_info:
        return None

    anime_id, season_id, ep_num = ep_info
    fresh_jk = fetch_fresh_jkplayer_url(anime_id, season_id, ep_num)
    if not fresh_jk:
        return None

    try:
        req = urllib.request.Request(fresh_jk, headers=HEADERS)
        content = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        m = re.search(r'url:\s*["\']([^"\']+\.m3u8[^"\']*)["\']', content)
        if not m:
            m = re.search(r'<source\s+[^>]*src=["\']([^"\']+\.m3u8[^"\']*)["\']', content)
        if not m:
            m = re.search(r'["\'](https?://[^"\']+\.m3u8[^"\']*)["\']', content)
        if m:
            m3u8_url = m.group(1)
            FRESH_M3U8_CACHE[t_hash] = (m3u8_url, time.time())
            print(f"[JIT REFRESH] Successfully resolved fresh token for {anime_id} ep {ep_num}")
            return m3u8_url
    except Exception as e:
        print(f"[JIT REFRESH] Error extracting fresh m3u8: {e}")
    return None

# ==============================================================================
# SQLITE APPLE SILICON M3 CATALOG ENGINE (WAL + 256MB MMAP + FTS5)
# ==============================================================================
CATALOG_DB_PATH = os.environ.get('SOBERANO_CATALOG_DB', os.path.join(DATA_DIR, 'anime_catalog.sqlite'))
DB_LOCK = threading.Lock()

def get_db_connection():
    conn = sqlite3.connect(CATALOG_DB_PATH, timeout=10.0, check_same_thread=False)
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.execute("PRAGMA cache_size = -32000;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute("PRAGMA mmap_size = 268435456;")
    conn.execute("PRAGMA wal_autocheckpoint = 1000;")
    return conn

def init_catalog_db():
    try:
        with DB_LOCK, get_db_connection() as conn:
            cur = conn.cursor()
            cur.execute("""
            CREATE TABLE IF NOT EXISTS catalog_animes (
                slug TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                synopsis TEXT,
                poster TEXT,
                studio TEXT,
                type TEXT,
                status TEXT,
                genres TEXT,
                episodes_count INTEGER DEFAULT 0,
                popularity_rank INTEGER DEFAULT 999999,
                page_num INTEGER DEFAULT 1,
                updated_at INTEGER
            );
            """)
            cur.execute("CREATE INDEX IF NOT EXISTS idx_cat_pop ON catalog_animes(popularity_rank, slug);")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_cat_type ON catalog_animes(type, popularity_rank);")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_cat_status ON catalog_animes(status, popularity_rank);")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_cat_page ON catalog_animes(page_num, popularity_rank);")
            
            cur.execute("""
            CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5(
                slug UNINDEXED,
                title,
                synopsis,
                studio
            );
            """)
            
            cur.execute("""
            CREATE TABLE IF NOT EXISTS cached_episodes (
                slug TEXT,
                episode INTEGER,
                direct_m3u8 TEXT,
                backup_stream TEXT,
                fallback_url TEXT,
                updated_at INTEGER,
                PRIMARY KEY (slug, episode)
            );
            """)
            conn.commit()
            print("[DB] SQLite catalog initialized with WAL, 256MB mmap and FTS5.")
    except Exception as e:
        print(f"[DB] Error initializing SQLite catalog: {e}")

def save_animes_to_db(items, page_num=1):
    if not items:
        return
    now = int(time.time())
    try:
        with DB_LOCK, get_db_connection() as conn:
            cur = conn.cursor()
            for idx, a in enumerate(items):
                slug = a.get('slug') or str(a.get('id') or a.get('title'))
                title = a.get('title', '')
                synopsis = a.get('synopsis', '')
                poster = a.get('poster') or a.get('image', '')
                studio = a.get('studio') or a.get('studios', '')
                atype = a.get('type', 'TV')
                status = a.get('status') or a.get('estado', 'Finalizado')
                rank = (page_num - 1) * 30 + idx + 1
                cur.execute("""
                INSERT OR REPLACE INTO catalog_animes 
                (slug, title, synopsis, poster, studio, type, status, popularity_rank, page_num, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (slug, title, synopsis, poster, studio, atype, status, rank, page_num, now))
                cur.execute("DELETE FROM catalog_fts WHERE slug = ?", (slug,))
                cur.execute("INSERT INTO catalog_fts (slug, title, synopsis, studio) VALUES (?, ?, ?, ?)", (slug, title, synopsis, studio))
            conn.commit()
    except Exception as e:
        print(f"[DB] Error saving animes to DB: {e}")

def catalog_background_sync_worker():
    """Background worker that politely populates all 169 pages (5,057 series) into SQLite."""
    time.sleep(4)
    print("[SYNC] Starting background catalog synchronization to SQLite...")
    try:
        con = get_db_connection()
        cur = con.cursor()
        cur.execute("SELECT COUNT(*) FROM catalog_animes;")
        initial_count = cur.fetchone()[0]
        con.close()
        
        if initial_count >= 5050:
            print(f"[SYNC] SQLite Catalog already fully populated with {initial_count} series.")
            return

        for p in range(1, 170):
            try:
                con = get_db_connection()
                cur = con.cursor()
                cur.execute("SELECT COUNT(*) FROM catalog_animes WHERE page_num = ?;", (p,))
                count_page = cur.fetchone()[0]
                con.close()
                if count_page >= 30:
                    continue

                url = f'https://jkanime.net/directorio?p={p}&filtro=popularidad'
                req = urllib.request.Request(url, headers=HEADERS)
                html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
                m = re.search(r'var\s+animes\s*=\s*(\{.*?\});\s*(?:var|\n)', html)
                if m:
                    raw = json.loads(m.group(1))
                    items = raw.get('data', [])
                    cleaned_data = []
                    for a in items:
                        cleaned_data.append({
                            'slug': a.get('slug') or str(a.get('id')),
                            'title': a.get('title', ''),
                            'synopsis': a.get('synopsis', ''),
                            'poster': a.get('image', ''),
                            'studio': a.get('studios', ''),
                            'type': a.get('type', 'TV'),
                            'status': a.get('estado', 'Finalizado')
                        })
                    save_animes_to_db(cleaned_data, p)
                    time.sleep(0.3)
            except Exception as e:
                time.sleep(1.0)
        print("[SYNC] Completed background catalog sync! Full catalog indexed in SQLite.")
    except Exception as e:
        print(f"[SYNC] Fatal error in background sync: {e}")

def parse_m3u8_playlist(pl_url):
    """Fetch and parse m3u8 playlist lines and EXTINF segment durations."""
    segs, durs = [], {}
    try:
        req_p = urllib.request.Request(pl_url, headers=HEADERS)
        with urllib.request.urlopen(req_p, timeout=6) as r_p:
            raw_pl = r_p.read().decode('utf-8', errors='ignore')
        if '#EXT-X-STREAM-INF' in raw_pl:
            for line in raw_pl.splitlines():
                line_s = line.strip()
                if line_s and not line_s.startswith('#'):
                    var_url = urllib.parse.urljoin(pl_url, line_s)
                    return parse_m3u8_playlist(var_url)
        cur_d = 6.0
        for line in raw_pl.splitlines():
            line_s = line.strip()
            if line_s.startswith('#EXTINF:'):
                try:
                    cur_d = float(line_s.split(':')[1].split(',')[0].strip())
                except Exception:
                    cur_d = 6.0
            elif line_s and not line_s.startswith('#'):
                s_url = urllib.parse.urljoin(pl_url, line_s)
                segs.append(s_url)
                durs[s_url] = cur_d
                cur_d = 6.0
    except Exception:
        pass
    return segs, durs

def prebuffer_stream(slug, ep_num):
    """Pre-resolve stream and download master playlist + first 3 TS chunks into RAM."""
    try:
        base_url = f"http://127.0.0.1:{PORT}"
        stream_data = get_episode_stream_data(slug, ep_num, base_url)
        m3u8_url = stream_data.get('m3u8_url')
        if not m3u8_url and stream_data.get('servers'):
            for s in stream_data['servers']:
                if s.get('format') == 'm3u8' and s.get('url'):
                    m3u8_url = s['url']
                    break
        if m3u8_url and m3u8_url.startswith('http'):
            with CACHE_LOCK:
                cached_entry = PLAYLIST_METADATA_CACHE.get(m3u8_url)
            if cached_entry:
                segs = cached_entry[0]
            else:
                segs, durs = parse_m3u8_playlist(m3u8_url)
                if segs:
                    total_duration = max(60.0, sum(durs.values()))
                    virtual_size = (int(total_duration * 300000) // 188) * 188
                    with CACHE_LOCK:
                        PLAYLIST_METADATA_CACHE[m3u8_url] = (segs, durs, total_duration, virtual_size, m3u8_url)
            if segs:
                needed = []
                with CACHE_LOCK:
                    for s in segs[:3]:
                        if s not in RAM_CACHE:
                            needed.append(s)
                if needed:
                    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
                        list(pool.map(download_one_segment, needed))
                    print(f"[PREBUFFER] Successfully buffered {len(needed)} initial segments into RAM for {slug} ep {ep_num}")
    except Exception as e:
        print(f"[PREBUFFER] Error prebuffering {slug} ep {ep_num}: {e}")

# ==============================================================================
# JKANIME UNIVERSAL SCRAPING & CATALOG API (HIGH-PERFORMANCE HYBRID)
# ==============================================================================
def search_jkanime(q):
    if not q:
        return []
    q_clean = q.strip()
    
    # 1. Try SQLite FTS5 first (< 1ms!)
    try:
        with DB_LOCK, get_db_connection() as conn:
            cur = conn.cursor()
            fts_query = f"{q_clean}*"
            cur.execute("""
            SELECT c.slug, c.title, c.synopsis, c.poster, c.studio, c.type, c.status 
            FROM catalog_fts f 
            JOIN catalog_animes c ON f.slug = c.slug 
            WHERE catalog_fts MATCH ? 
            LIMIT 30;
            """, (fts_query,))
            rows = cur.fetchall()
            if rows:
                results = []
                for r in rows:
                    results.append({
                        'slug': r[0],
                        'title': r[1],
                        'synopsis': r[2],
                        'poster': r[3],
                        'studio': r[4],
                        'type': r[5],
                        'status': r[6]
                    })
                return results
            
            # Fallback to LIKE in DB
            cur.execute("""
            SELECT slug, title, synopsis, poster, studio, type, status 
            FROM catalog_animes 
            WHERE title LIKE ? OR slug LIKE ? 
            ORDER BY popularity_rank ASC 
            LIMIT 30;
            """, (f"%{q_clean}%", f"%{q_clean}%"))
            rows = cur.fetchall()
            if rows:
                results = []
                for r in rows:
                    results.append({
                        'slug': r[0],
                        'title': r[1],
                        'synopsis': r[2],
                        'poster': r[3],
                        'studio': r[4],
                        'type': r[5],
                        'status': r[6]
                    })
                return results
    except Exception as e:
        print(f"[DB] Error in FTS search: {e}")

    # 2. Web search fallback if not in DB yet
    try:
        url = f'https://jkanime.net/buscar/{urllib.parse.quote(q_clean)}/'
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        items = []
        pattern = r'<div class="anime__item">.*?<a\s+href="https://jkanime\.net/([^/]+)/".*?data-setbg="([^"]+)".*?<h5><a[^>]*>(.*?)</a></h5>'
        for m in re.finditer(pattern, html, re.DOTALL):
            items.append({
                'slug': m.group(1),
                'poster': m.group(2),
                'title': m.group(3).strip(),
                'type': 'TV',
                'status': 'Finalizado'
            })
        if items:
            threading.Thread(target=save_animes_to_db, args=(items, 1), daemon=True).start()
        return items
    except Exception as e:
        print(f"[SCRAPER] Error in search_jkanime: {e}")
        return []

def get_popular_jkanime():
    try:
        url = 'https://jkanime.net/'
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        pattern = r'<div class="card">\s*<a href="https://jkanime\.net/([^/]+)/"><div class="card-img"><img class="card-img-top" src="([^"]+)"[^>]*>.*?data-rank="(\d+)".*?<h5 class="card-title">([^<]+)</h5>\s*<div class="card-synopsis[^"]*">([^<]*)</div>'
        items = []
        for m in re.finditer(pattern, html, re.DOTALL):
            items.append({
                'slug': m.group(1),
                'poster': m.group(2),
                'rank': int(m.group(3)),
                'title': m.group(4).strip(),
                'synopsis': m.group(5).strip()
            })
        return items
    except Exception as e:
        print(f"[SCRAPER] Error in get_popular_jkanime: {e}")
        return []

def get_recent_jkanime():
    try:
        url = 'https://jkanime.net/'
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        recent = []
        for m in re.finditer(r'<a[^>]+href=[\x22\x27]https://jkanime\.net/([a-zA-Z0-9\-]+)/(\d+)/?[\x22\x27][^>]*>(.*?)</a>', html, re.DOTALL):
            slug, ep, raw_title = m.group(1), m.group(2), m.group(3)
            title = re.sub(r'<[^>]+>', '', raw_title).strip()
            title = re.sub(r'^(Ep\s+\d+|ONA)\s+[a-zA-ZáéíóúÁÉÍÓÚñÑ]+\s+\d+', '', title).strip()
            if title and not any(x['slug'] == slug for x in recent) and not any(x in slug for x in ['directorio', 'horario', 'top']):
                recent.append({
                    'title': title,
                    'slug': slug,
                    'latest_ep': ep,
                    'poster': f'https://cdn.jkdesa.com/assets/images/animes/image/{slug}.jpg'
                })
        return recent
    except Exception as e:
        print(f"[SCRAPER] Error in get_recent_jkanime: {e}")
        return []

ANIME_INFO_CACHE = {}

def get_anime_info(slug):
    now = time.time()
    if slug in ANIME_INFO_CACHE and now - ANIME_INFO_CACHE[slug]['ts'] < 7200:
        return ANIME_INFO_CACHE[slug]['data']

    if slug == 'ninku':
        return {
            'slug': 'ninku',
            'title': 'NINKU -忍空-',
            'synopsis': 'Ambientada tras la caída del Shogunato en la Era Edo/Meiji ficticia, Fuusuke es un niño de apariencia infantil pero un temible maestro del Ninku (un arte marcial que combina las técnicas ninja con el kárate y el control elemental del viento). Como ex-capitán del Primer Cuerpo Ninku (Fūsuke del Viento), viaja por el país en busca de sus antiguos camaradas capitanes (Aicho y Tōji) para defender a los indefensos de los remanentes corruptos del Ejército Imperial.',
            'episodes_count': 55,
            'episodes': 55,
            'poster': 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx912-3uK0m0NF29Br.jpg',
            'banner': 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/912-piEFgeREYztk.jpg',
            'genres': ['Acción', 'Aventura', 'Shounen', 'Artes Marciales', 'Ninja'],
            'status': 'Concluido',
            'type': 'Serie',
            'studio': 'Studio Pierrot'
        }

    normalized_slug = slug
    if slug == 'mushoku':
        normalized_slug = 'mushoku-tensei-isekai-ittara-honki-dasu'
    elif slug == 'black_clover':
        normalized_slug = 'black-clover-tv'

    try:
        url = f'https://jkanime.net/{normalized_slug}/'
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        
        # 1. Title
        t_m = re.search(r'<meta property=[\x22\x27]og:title[\x22\x27]\s+content=[\x22\x27](.*?)[\x22\x27]', html)
        if t_m:
            title = re.sub(r'\s*-\s*anime\s+.*$', '', t_m.group(1)).strip()
        else:
            h3s = [x.strip() for x in re.findall(r'<h3>(.*?)</h3>', html) if x.strip() not in ['Buscado recientemente:', 'Temporadas y relacionados', 'No se encontró.', 'Más secciones', 'Te recomendamos']]
            title = h3s[0] if h3s else slug

        # 2. Synopsis
        p_m = re.search(r'<p\s+class=[\x22\x27]scroll[\x22\x27][^>]*>(.*?)</p>', html, re.DOTALL)
        if p_m:
            synopsis = re.sub(r'<[^>]+>', '', p_m.group(1)).strip()
        else:
            m_d = re.search(r'<meta[^>]+description[^>]+content=[\x22\x27](.*?)[\x22\x27]', html, re.DOTALL)
            synopsis = m_d.group(1).strip() if m_d else ''

        # 3. Episode count
        ep_m = re.search(r'<span>Episodios:</span>\s*([^<]+)', html)
        ep_str = ep_m.group(1).strip() if ep_m else ''
        try:
            eps_count = int(ep_str)
            if eps_count <= 0:
                uep_m = re.search(r'id=[\x22\x27]uep[\x22\x27][^>]*>.*?(\d+)', html)
                if uep_m:
                    eps_count = int(uep_m.group(1))
                else:
                    links = re.findall(rf'{normalized_slug}/(\d+)/', html)
                    eps_count = max(map(int, links)) if links else 12
        except Exception:
            eps_count = 12
            links = re.findall(rf'{normalized_slug}/(\d+)/', html)
            if links:
                eps_count = max(map(int, links))

        # 4. Poster
        poster_m = re.search(r'<meta property="og:image" content="(.*?)"', html)
        poster = poster_m.group(1) if poster_m else f'https://cdn.jkdesa.com/assets/images/animes/image/{normalized_slug}.jpg'

        # 5. Genres
        genres = list(dict.fromkeys(re.findall(r'<a href=[\x22\x27]https://jkanime\.net/genero/[^/]+/[\x22\x27]>([^<]+)</a>', html)))

        # 6. Studio
        studio_m = re.search(r'<span>Studios:</span>\s*<a[^>]*>([^<]+)</a>', html)
        studio = studio_m.group(1).strip() if studio_m else ''

        result = {
            'slug': slug,
            'title': title,
            'synopsis': synopsis,
            'episodes_count': eps_count,
            'poster': poster,
            'genres': genres,
            'studio': studio
        }
        ANIME_INFO_CACHE[slug] = {'data': result, 'ts': now}
        return result
    except Exception as e:
        print(f"[SCRAPER] Error in get_anime_info for {slug}: {e}")
        return {
            'slug': slug,
            'title': slug.replace('-', ' ').title(),
            'synopsis': 'Sinopsis no disponible temporalmente.',
            'episodes_count': 12,
            'poster': f'https://cdn.jkdesa.com/assets/images/animes/image/{slug}.jpg',
            'genres': [],
            'studio': ''
        }

CATALOG_CACHE = {}

def get_catalog_page(p=1, filtro='popularidad', genero='', tipo='', estado=''):
    try:
        p = max(1, int(p))
    except Exception:
        p = 1
    cache_key = f"{p}_{filtro}_{genero}_{tipo}_{estado}"
    now = time.time()
    if cache_key in CATALOG_CACHE and now - CATALOG_CACHE[cache_key]['ts'] < 3600:
        return CATALOG_CACHE[cache_key]['data']

    # 1. Fast SQLite Query if no specialized genre filter (sub-millisecond latency)
    if not genero and (not tipo or tipo.lower() in ('tv', 'movie', 'ova', 'special', 'pelicula', 'peliculas')) and (not estado):
        try:
            with DB_LOCK, get_db_connection() as conn:
                cur = conn.cursor()
                offset = (p - 1) * 30
                where_clauses = []
                params = []
                if tipo:
                    clean_type = 'Movie' if 'pelic' in tipo.lower() else tipo
                    where_clauses.append("type LIKE ?")
                    params.append(f"%{clean_type}%")
                where_str = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
                
                cur.execute(f"SELECT slug, title, synopsis, poster, studio, type, status FROM catalog_animes {where_str} ORDER BY popularity_rank ASC LIMIT 30 OFFSET ?;", (*params, offset))
                rows = cur.fetchall()
                
                cur.execute("SELECT COUNT(*) FROM catalog_animes;")
                total_in_db = cur.fetchone()[0]
                
                if len(rows) >= 30 or (total_in_db > 0 and offset + len(rows) >= total_in_db and total_in_db > 400):
                    animes = []
                    for r in rows:
                        animes.append({
                            'id': r[0],
                            'slug': r[0],
                            'title': r[1],
                            'synopsis': r[2],
                            'poster': r[3],
                            'studio': r[4],
                            'type': r[5],
                            'status': r[6]
                        })
                    result = {
                        'current_page': p,
                        'last_page': max(169, (total_in_db + 29) // 30),
                        'total': max(5057, total_in_db),
                        'filtro': filtro,
                        'genero': genero,
                        'tipo': tipo,
                        'estado': estado,
                        'animes': animes
                    }
                    CATALOG_CACHE[cache_key] = {'data': result, 'ts': now}
                    return result
        except Exception as e:
            print(f"[DB] Error querying catalog from SQLite: {e}")

    params = [f"p={p}"]
    if filtro:
        params.append(f"filtro={urllib.parse.quote(filtro)}")
    if genero:
        params.append(f"genero={urllib.parse.quote(genero)}")
    if tipo:
        params.append(f"tipo={urllib.parse.quote(tipo)}")
    if estado:
        params.append(f"estado={urllib.parse.quote(estado)}")

    url = f'https://jkanime.net/directorio?{"&".join(params)}'
    try:
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=6).read().decode('utf-8', errors='ignore')
        m = re.search(r'var\s+animes\s*=\s*(\{.*?\});\s*(?:var|\n)', html)
        if m:
            raw = json.loads(m.group(1))
            cleaned_data = []
            for a in raw.get('data', []):
                cleaned_data.append({
                    'id': a.get('slug') or str(a.get('id')),
                    'slug': a.get('slug', ''),
                    'title': a.get('title', ''),
                    'synopsis': a.get('synopsis', ''),
                    'poster': a.get('image', ''),
                    'studio': a.get('studios', ''),
                    'type': a.get('type', 'TV'),
                    'status': a.get('estado', 'Finalizado')
                })
            # Upsert into SQLite in background
            threading.Thread(target=save_animes_to_db, args=(cleaned_data, p), daemon=True).start()

            result = {
                'current_page': raw.get('current_page', p),
                'last_page': raw.get('last_page', 169),
                'total': raw.get('total', 5057),
                'filtro': filtro,
                'genero': genero,
                'tipo': tipo,
                'estado': estado,
                'animes': cleaned_data
            }
            CATALOG_CACHE[cache_key] = {'data': result, 'ts': now}
            return result
    except Exception as e:
        print(f"[CATALOG] Error fetching catalog {cache_key}: {e}")
    return {'current_page': p, 'last_page': 169, 'total': 0, 'animes': []}

PIERROT_RAW_CACHE = {}

def get_clean_pierrot_stream(yt_id):
    now = time.time()
    if yt_id in PIERROT_RAW_CACHE:
        cached_url, ts = PIERROT_RAW_CACHE[yt_id]
        if now - ts < 14400: # 4 hours cache
            return cached_url
    try:
        yt_bin = '/opt/homebrew/bin/yt-dlp' if os.path.exists('/opt/homebrew/bin/yt-dlp') else 'yt-dlp'
        cmd = [yt_bin, '-g', '-f', 'best[ext=mp4]/best', f'https://www.youtube.com/watch?v={yt_id}']
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=8)
        if res.returncode == 0:
            url = res.stdout.strip().split('\n')[0]
            if url.startswith('http'):
                PIERROT_RAW_CACHE[yt_id] = (url, now)
                return url
    except Exception as e:
        print(f"[PIERROT RAW] Error extracting stream for {yt_id}: {e}")
    return None

def get_episode_stream_data(slug, ep_num, base_url):
    """Scrape episode stream data and return clean direct m3u8 URLs + fallback options."""
    if slug == 'ninku':
        try:
            ep = max(1, min(55, int(ep_num)))
        except Exception:
            ep = 1
        archive_url = f"https://archive.org/download/Ninku-English-Sub/Ninku%20%5BEpisode%20{ep:02d}%5D%20English%20Sub.mp4"
        archive_embed = f"https://archive.org/embed/Ninku-English-Sub/Ninku%20%5BEpisode%20{ep:02d}%5D%20English%20Sub.mp4"
        
        servers = [
            {
                'name': '⚡ Archive.org HD Directo (Cero Buffering)',
                'type': 'direct',
                'format': 'mp4',
                'url': archive_url,
                'target': archive_url,
                'proxied_url': archive_url
            },
            {
                'name': '🏛️ Reproductor Legal Embebido',
                'type': 'iframe',
                'format': 'iframe',
                'url': archive_embed,
                'embed_url': archive_embed,
                'target': archive_embed,
                'proxied_url': archive_embed
            }
        ]
        yt_map = {
            1: 'l8NS7otsQnc',
            2: 'hQisu_Iqfx8',
            3: 'WHa_8o4yVcM',
            4: 'x4lnz14mOjI',
            5: '12aYoa7EoHw'
        }
        direct_stream = archive_url
        if ep in yt_map:
            clean_url = get_clean_pierrot_stream(yt_map[ep])
            if clean_url:
                direct_stream = clean_url
                servers.insert(0, {
                    'name': f'✨ Studio Pierrot 100% RAW (Limpio Sin Letras)',
                    'type': 'direct',
                    'format': 'mp4',
                    'url': clean_url,
                    'target': clean_url,
                    'proxied_url': clean_url
                })
            yt_url = f"https://www.youtube-nocookie.com/embed/{yt_map[ep]}"
            servers.append({
                'name': f'📺 Studio Pierrot Oficial Ep {ep} (YouTube)',
                'type': 'iframe',
                'format': 'iframe',
                'url': yt_url,
                'embed_url': yt_url,
                'target': yt_url,
                'proxied_url': yt_url
            })
        
        subtitles = []
        sub_filename = f"ninku_ep{ep:02d}_es.vtt"
        sub_path = os.path.join(SUBTITLES_DIR, sub_filename)
        if os.path.exists(sub_path):
            subtitles.append({
                'lang': 'es',
                'label': 'Español (Oficial Studio Pierrot)' if ep <= 5 else ('Español (Saizen BD)' if ep <= 37 else 'Español (Apple Vision M3 Neural)'),
                'src': f"{base_url}/subtitles/{sub_filename}",
                'default': True
            })

        return {
            'slug': 'ninku',
            'episode': ep,
            'total_episodes': 55,
            'direct_m3u8': direct_stream,
            'servers': servers,
            'subtitles': subtitles
        }

    normalized_slug = slug
    if slug == 'mushoku':
        normalized_slug = 'mushoku-tensei-isekai-ittara-honki-dasu'
    elif slug == 'black_clover':
        normalized_slug = 'black-clover-tv'

    url = f'https://jkanime.net/{normalized_slug}/{ep_num}/'
    servers = []
    direct_m3u8 = None

    try:
        req = urllib.request.Request(url, headers=HEADERS)
        html = urllib.request.urlopen(req, timeout=5).read().decode('utf-8', errors='ignore')
        videos = re.findall(r'video\[\d+\]\s*=\s*[\x22\x27]<iframe[^>]*src=[\x22\x27]([^\x22\x27]+)[\x22\x27]', html)
        
        for v in videos:
            s_name = '⚡ Servidor Directo'
            s_type = 'iframe'
            extracted_stream = None

            if 'jkplayer/um?' in v:
                s_name = '⚡ Desu HD (Pre-búfer RAM)'
                s_type = 'direct'
            elif 'jkplayer/umv?' in v:
                s_name = '⚡ Magi Stream (Pre-búfer RAM)'
                s_type = 'direct'
            elif 'jkplayer/jk?' in v:
                s_name = '⚡ Direct MP4 (RAM)'
                s_type = 'direct'
            elif 'mp4upload' in v:
                s_name = 'MP4Upload'
                s_type = 'iframe'

            if 'jkplayer' in v:
                try:
                    r_v = urllib.request.Request(v, headers=HEADERS)
                    emb_html = urllib.request.urlopen(r_v, timeout=4).read().decode('utf-8', errors='ignore')
                    extracted_stream = extract_stream_from_html(emb_html)
                except Exception:
                    pass

            target = extracted_stream if extracted_stream else v
            if extracted_stream and not direct_m3u8:
                direct_m3u8 = extracted_stream

            encoded_target = urllib.parse.quote(target, safe='')
            proxied_url = f"{base_url}/stream.m3u8?url={encoded_target}&slug={slug}&ep={ep_num}"

            m_t = re.search(r'[?&]t=([a-f0-9]{32})', v)
            if m_t:
                DYNAMIC_STREAM_MAP[m_t.group(1)] = (slug, int(ep_num))
            DYNAMIC_STREAM_MAP[target] = (slug, int(ep_num))

            servers.append({
                'name': s_name,
                'url': target,
                'stream_url': proxied_url,
                'type': s_type,
                'format': 'm3u8' if (extracted_stream and '.m3u8' in extracted_stream) else ('mp4' if (extracted_stream and '.mp4' in extracted_stream) else 'iframe'),
                'embed_url': v
            })
    except Exception as e:
        print(f"[API] Error in get_episode_stream_data: {e}")

    default_stream_url = ""
    if direct_m3u8:
        default_stream_url = f"{base_url}/stream.m3u8?url={urllib.parse.quote(direct_m3u8, safe='')}&slug={slug}&ep={ep_num}"
    elif servers:
        default_stream_url = servers[0].get('stream_url', '')

    return {
        'slug': slug,
        'episode': ep_num,
        'm3u8_url': direct_m3u8 or "",
        'stream_url': default_stream_url,
        'servers': servers
    }


# ==============================================================================
# TMDB & NABBY MULTI-PROVIDER PROXY ENGINE ($0 API, ESPAÑOL FORZADO, LRU CACHE)
# ==============================================================================
TMDB_CACHE = {}
TMDB_CACHE_LOCK = threading.Lock()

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

def fetch_tmdb_proxy(subpath, query_dict):
    # Forzar español según directiva soberana
    if 'language' not in query_dict:
        query_dict['language'] = ['es-ES']
    
    encoded_query = urllib.parse.urlencode(query_dict, doseq=True)
    cache_key = f"{subpath}?{encoded_query}"
    now = time.time()
    
    with TMDB_CACHE_LOCK:
        if cache_key in TMDB_CACHE and now - TMDB_CACHE[cache_key]['ts'] < 3600:
            return TMDB_CACHE[cache_key]['data']
            
    upstream_url = f"https://nabby.pro/api/tmdb/{subpath}"
    if encoded_query:
        upstream_url = f"{upstream_url}?{encoded_query}"
        
    try:
        req = urllib.request.Request(upstream_url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)',
            'Accept': 'application/json'
        })
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = resp.read()
            with TMDB_CACHE_LOCK:
                TMDB_CACHE[cache_key] = {'data': data, 'ts': now}
            return data
    except Exception as e:
        return json.dumps({'error': str(e), 'results': []}).encode('utf-8')


def prebuffer_tmdb_hls(master_url, base_url, tmdb_id):
    """Pre-buffers master playlist, AES-128 key, and first media chunks directly into RAM."""
    try:
        req = urllib.request.Request(master_url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
            'Referer': 'https://vixsrc.to/'
        })
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw_master = resp.read().decode('utf-8', errors='ignore')

        # 1. Pre-fetch AES-128 key if not already cached
        if not AES_KEY_CACHE.get('vix_enc_key'):
            try:
                k_req = urllib.request.Request('https://vixsrc.to/storage/enc.key', headers={
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
                    'Referer': 'https://vixsrc.to/'
                })
                with urllib.request.urlopen(k_req, timeout=4) as k_resp:
                    k_data = k_resp.read()
                    if len(k_data) == 16:
                        AES_KEY_CACHE['vix_enc_key'] = k_data
            except Exception:
                pass

        # 2. Find the 1080p or 720p variant URI
        variant_urls = []
        for line in raw_master.splitlines():
            line_s = line.strip()
            if line_s.startswith('http') and ('.m3u8' in line_s or 'rendition=' in line_s or 'type=video' in line_s):
                variant_urls.append(line_s)

        if variant_urls:
            target_variant = variant_urls[0] # Highest quality (1080p)
            v_req = urllib.request.Request(target_variant, headers={
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
                'Referer': 'https://vixsrc.to/'
            })
            with urllib.request.urlopen(v_req, timeout=5) as v_resp:
                raw_media = v_resp.read().decode('utf-8', errors='ignore')

            # Pre-cache first segment
            for m_line in raw_media.splitlines():
                m_s = m_line.strip()
                if m_s.startswith('http') and ('.ts' in m_s or '.html' in m_s or '/video/' in m_s):
                    seg_req = urllib.request.Request(m_s, headers={
                        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
                        'Referer': 'https://vixsrc.to/'
                    })
                    with urllib.request.urlopen(seg_req, timeout=5) as s_resp:
                        s_data = s_resp.read()
                        with CACHE_LOCK:
                            RAM_CACHE[m_s] = s_data
                    break
        print(f"[TMDB PRE-BUFFER] Pre-warmed HLS master & segments in RAM for TMDB {tmdb_id}")
    except Exception as e:
        print(f"[TMDB PRE-BUFFER] Notice: {e}")

def resolve_direct_tmdb_stream(tmdb_id, media_type='movie', season=1, episode=1, lang='es'):
    """Resolve direct HLS Master Playlist (.m3u8) for TMDB movie or tv series via VixSrc reverse-engineered endpoint."""
    cache_key = f"{media_type}_{tmdb_id}_{season}_{episode}_{lang}"
    now = time.time()
    with TMDB_STREAM_LOCK:
        if cache_key in TMDB_STREAM_CACHE:
            entry = TMDB_STREAM_CACHE[cache_key]
            if now < entry.get('expires_at', 0):
                return entry['data']

    try:
        is_tv = media_type == 'tv' or (season is not None and episode is not None and media_type != 'movie')
        api_url = f"https://vixsrc.to/api/tv/{tmdb_id}/{season}/{episode}" if is_tv else f"https://vixsrc.to/api/movie/{tmdb_id}"
        req = urllib.request.Request(api_url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            'Referer': f"https://vixsrc.to/tv/{tmdb_id}/{season}/{episode}" if is_tv else f"https://vixsrc.to/movie/{tmdb_id}"
        })
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode('utf-8'))

        embed_path = data.get('src') or data.get('embed')
        if not embed_path:
            return None

        embed_url = urllib.parse.urljoin('https://vixsrc.to', embed_path)
        req2 = urllib.request.Request(embed_url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            'Referer': f"https://vixsrc.to/tv/{tmdb_id}/{season}/{episode}" if is_tv else f"https://vixsrc.to/movie/{tmdb_id}"
        })
        with urllib.request.urlopen(req2, timeout=8) as resp2:
            html = resp2.read().decode('utf-8')

        m_token = re.search(r'[\'"]token[\'"]\s*:\s*[\'"]([^\'"]+)[\'"]', html)
        m_expires = re.search(r'[\'"]expires[\'"]\s*:\s*[\'"]([^\'"]+)[\'"]', html)
        m_url = re.search(r'url\s*:\s*[\'"](https?://[^\'"]+)[\'"]', html)

        if not (m_token and m_expires and m_url):
            return None

        token = m_token.group(1)
        expires = m_expires.group(1)
        base_playlist = m_url.group(1)
        playlist_url = f"{base_playlist}?token={token}&expires={expires}&h=1&lang={lang}"

        result_data = {
            'status': 'ok',
            'master_url': playlist_url,
            'embed_url': embed_url,
            'token': token,
            'expires': expires
        }

        try:
            exp_ts = int(expires)
            cache_ttl = min(3600, max(300, exp_ts - int(now) - 300))
        except Exception:
            cache_ttl = 1800

        with TMDB_STREAM_LOCK:
            TMDB_STREAM_CACHE[cache_key] = {
                'data': result_data,
                'expires_at': now + cache_ttl
            }

        return result_data
    except Exception as e:
        logger.warning(f"[resolve_direct_tmdb_stream] Error: {e}")
        return None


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

def auto_align_sub_with_master(sub_path, master_playlist_text, target_url):
    try:
        m_eng = re.search(r'#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]+LANGUAGE=[\'\"](eng|en)[\'\"][^\n]+URI=[\'\"]([^\'\"]+)[\'\"]', master_playlist_text)
        if not m_eng:
            return
        eng_sub_uri = m_eng.group(2)
        eng_sub_url = urllib.parse.urljoin(target_url, eng_sub_uri)
        req = urllib.request.Request(eng_sub_url, headers=get_headers_for_url(eng_sub_url))
        with urllib.request.urlopen(req, timeout=5) as resp:
            sub_m3u8 = resp.read().decode('utf-8')

        first_vtt_url = None
        for line in sub_m3u8.splitlines():
            line_s = line.strip()
            if line_s and not line_s.startswith('#'):
                first_vtt_url = urllib.parse.urljoin(eng_sub_url, line_s)
                break
        if not first_vtt_url:
            return

        req2 = urllib.request.Request(first_vtt_url, headers=get_headers_for_url(first_vtt_url))
        with urllib.request.urlopen(req2, timeout=5) as resp2:
            en_vtt_text = resp2.read().decode('utf-8', errors='ignore')

        t_en = parse_first_dialogue_time(en_vtt_text)
        if t_en is None:
            return

        if not os.path.exists(sub_path):
            return
        with open(sub_path, 'r', encoding='utf-8') as f:
            es_vtt_text = f.read()

        t_es = parse_first_dialogue_time(es_vtt_text)
        if t_es is None:
            return

        diff = t_en - t_es
        if abs(diff) > 0.4 and abs(diff) < 25.0:
            aligned_text = shift_vtt_content(es_vtt_text, diff)
            with open(sub_path, 'w', encoding='utf-8') as f:
                f.write(aligned_text)
            logger.info(f"[SOBERANO SUB-ALIGN] Sincronización automática de subtítulo: {diff:+.3f}s aplicada en {os.path.basename(sub_path)}")
    except Exception as e:
        logger.warning(f"[SOBERANO SUB-ALIGN] Notice: {e}")

def get_spanish_sub(tmdb_id, media_type='movie', season=1, episode=1):
    sub_dir = SUBTITLES_DIR
    os.makedirs(sub_dir, exist_ok=True)
    filename = f"auto_{media_type}_{tmdb_id}_{season}_{episode}.vtt"
    dest = os.path.join(sub_dir, filename)
    if os.path.exists(dest) and os.path.getsize(dest) > 100:
        return f"/subtitles/{filename}"

    try:
        # 1. Fetch IMDB ID via TMDB proxy
        if media_type == 'movie':
            data_bytes = fetch_tmdb_proxy(f"movie/{tmdb_id}", {})
        else:
            data_bytes = fetch_tmdb_proxy(f"tv/{tmdb_id}/external_ids", {})
        
        tmdb_info = json.loads(data_bytes.decode('utf-8'))
        imdb_id = tmdb_info.get('imdb_id')
        if not imdb_id:
            return None

        # 2. Fetch Stremio OpenSubtitles v3
        if media_type == 'movie':
            stremio_url = f"https://opensubtitles-v3.strem.io/subtitles/movie/{imdb_id}.json"
        else:
            stremio_url = f"https://opensubtitles-v3.strem.io/subtitles/series/{imdb_id}:{season}:{episode}.json"

        req = urllib.request.Request(stremio_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=6) as resp:
            sub_data = json.loads(resp.read().decode('utf-8'))

        subs = sub_data.get('subtitles', [])
        es_subs = [s for s in subs if s.get('lang') in ('spa', 'es', 'es-la', 'es-es', 'spl')]
        if not es_subs:
            return None

        # Priorizar versiones WEB-DL / WEBRip sobre BluRay/HDTV para alineación temporal exacta
        es_subs = sorted(es_subs, key=lambda s: 0 if any(k in (s.get('id', '') + s.get('url', '')).lower() for k in ('web-dl', 'webrip', 'amzn', 'nf', 'dsnp', 'atvp', 'hmax')) else 1)

        # 3. Download and convert top Spanish subtitle
        sub_url = es_subs[0]['url']
        req_sub = urllib.request.Request(sub_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req_sub, timeout=8) as resp_sub:
            sub_bytes = resp_sub.read()

        try:
            srt_content = sub_bytes.decode('utf-8')
        except UnicodeDecodeError:
            try:
                srt_content = sub_bytes.decode('latin-1')
            except Exception:
                srt_content = sub_bytes.decode('utf-8', errors='ignore')

        vtt_content = srt_to_vtt(srt_content)
        if 'X-TIMESTAMP-MAP' not in vtt_content:
            vtt_content = 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n' + vtt_content.replace('WEBVTT\n', '').replace('WEBVTT\r\n', '').strip()
        with open(dest, 'w', encoding='utf-8') as f:
            f.write(vtt_content)

        return f"/subtitles/{filename}"
    except Exception as e:
        print(f"[SOBERANO SUB] Error auto-fetching Spanish subtitle for {media_type} {tmdb_id}: {e}")
        return None

def get_episode_stream(slug, ep_num):
    data = get_episode_stream_data(slug, ep_num, f'http://127.0.0.1:{PORT}')
    return data.get('servers', [])

class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

class StreamProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def parse_request(self):
        # Puerta de entrada común a GET/HEAD/POST/OPTIONS/SUBSCRIBE: solo LAN/loopback con Host y Origin confiables.
        if not super().parse_request():
            return False
        ok, reason = net_guards.check_request(self.client_address[0], self.headers)
        if not ok:
            logger.warning(f"[GUARD] Petición bloqueada ({reason}) desde {self.client_address[0]}: "
                           f"{self.command} {self.path[:80]} | Host={self.headers.get('Host')} Origin={self.headers.get('Origin')}")
            self.send_error(403, 'Forbidden')
            return False
        return True

    def end_headers(self):
        # S6: HTTP/1.1 safety guard — ensure every response has Content-Length, Transfer-Encoding, or Connection: close
        raw_hdrs = b"".join(getattr(self, "_headers_buffer", [])).lower()
        if b"content-length:" not in raw_hdrs and b"transfer-encoding:" not in raw_hdrs and b"connection:" not in raw_hdrs:
            self.send_header("Connection", "close")
        super().end_headers()

    def _fail_safe_redirect(self, location):
        """302 de respaldo hacia la URL original para que el reproductor del cliente la intente directo.
        Solo si es http(s) a un destino permitido; si no (file://, localhost, IPs locales...) responde 502 en vez de redirigir."""
        if not net_guards.is_safe_redirect_target(location):
            self.send_response(502)
            self.send_header('Content-Length', '0')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            return
        self.send_response(302)
        self.send_header('Location', location)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()

    def safe_write(self, data):
        """Safely write to client socket, suppressing broken pipe / connection reset errors."""
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _send_gena_initial_event(self, callback_url, sid):
        try:
            event_xml = (
                '<?xml version="1.0"?>\r\n'
                '<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">\r\n'
                '  <e:property>\r\n'
                '    <SystemUpdateID>1</SystemUpdateID>\r\n'
                '  </e:property>\r\n'
                '  <e:property>\r\n'
                '    <ContainerUpdateIDs></ContainerUpdateIDs>\r\n'
                '  </e:property>\r\n'
                '</e:propertyset>\r\n'
            ).encode('utf-8')
            req = urllib.request.Request(callback_url, data=event_xml, method='NOTIFY')
            req.add_header('Content-Type', 'text/xml; charset="utf-8"')
            req.add_header('NT', 'upnp:event')
            req.add_header('NTS', 'upnp:propchange')
            req.add_header('SID', sid)
            req.add_header('SEQ', '0')
            req.add_header('Content-Length', str(len(event_xml)))
            with urllib.request.urlopen(req, timeout=3) as resp:
                pass
        except Exception:
            pass

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        host_hdr = self.headers.get('Host', f'127.0.0.1:{PORT}')
        # Tope de cuerpo: subtítulos subidos hasta 4 MB; SOAP/UPnP mucho menos. Sin esto, un POST enorme llena RAM/disco.
        body_limit = 4 * 1024 * 1024 if parsed.path == '/api/subtitles/upload' else 256 * 1024
        try:
            body = net_guards.read_limited_body(self, body_limit).decode('utf-8', errors='ignore')
        except net_guards.BodyTooLarge:
            self.send_error(413, 'Payload Too Large')
            self.close_connection = True
            return
        except ValueError:
            self.send_error(400, 'Bad Content-Length')
            self.close_connection = True
            return

        if parsed.path == '/api/subtitles/upload':
            try:
                data = json.loads(body)
                content = data.get('content', '')
                filename = data.get('name', 'custom_subtitle')
                safe_name = re.sub(r'[^a-zA-Z0-9_\-]', '_', os.path.splitext(filename)[0])
                vtt_text = srt_to_vtt(content)
                target_filename = f"{safe_name}.vtt"
                sub_dir = SUBTITLES_DIR
                os.makedirs(sub_dir, exist_ok=True)
                target_path = os.path.join(sub_dir, target_filename)
                with open(target_path, 'w', encoding='utf-8') as f:
                    f.write(vtt_text)
                resp_obj = {
                    'status': 'ok',
                    'url': f'/subtitles/{target_filename}',
                    'filename': target_filename,
                    'label': 'Español (Subido)'
                }
            except Exception as e:
                resp_obj = {'status': 'error', 'message': str(e)}
            
            resp_bytes = json.dumps(resp_obj).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.safe_write(resp_bytes)
            return

        if parsed.path == '/upnp/control/cds':
            resp_xml = soberano_dlna.handle_cds_soap(body, host_hdr)
            resp_bytes = resp_xml.encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/xml; charset=utf-8')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('EXT', '')
            self.end_headers()
            self.safe_write(resp_bytes)
            return

        if parsed.path == '/upnp/control/cms':
            resp_xml = soberano_dlna.handle_cms_soap(body)
            resp_bytes = resp_xml.encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/xml; charset=utf-8')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('EXT', '')
            self.end_headers()
            self.safe_write(resp_bytes)
            return

    def do_SUBSCRIBE(self):
        callback_hdr = self.headers.get('CALLBACK', '')
        sid = self.headers.get('SID', 'uuid:soberano-sub-001')
        self.send_response(200)
        self.send_header('SID', sid)
        self.send_header('TIMEOUT', 'Second-1800')
        self.send_header('Server', 'Darwin/24.0 UPnP/1.0 DLNADOC/1.50 Soberano/1.0')
        self.send_header('Connection', 'close')
        self.end_headers()

        # UPnP GENA initial event: dispatch SEQ: 0 to callback URL if provided
        if callback_hdr:
            cb_urls = re.findall(r'<([^>]+)>', callback_hdr)
            for cb_url in cb_urls:
                if not net_guards.is_lan_callback(cb_url):
                    logger.warning(f"[GUARD] CALLBACK GENA ignorado (solo http://<IP LAN>): {cb_url[:80]}")
                    continue
                threading.Thread(target=self._send_gena_initial_event, args=(cb_url, sid), daemon=True).start()

    def do_UNSUBSCRIBE(self):
        self.send_response(200)
        self.send_header('Server', 'Darwin/24.0 UPnP/1.0 DLNADOC/1.50 Soberano/1.0')
        self.send_header('Connection', 'close')
        self.end_headers()

    def do_HEAD(self):
        self.do_GET(head_only=True)

    def do_GET(self, head_only=False):
        global CURRENT_PLAY_INDEX, ACTIVE_PLAYLIST_ID, MODIFIED_PLAYLIST_BYTES, MODIFIED_PLAYLIST_TEMPLATE
        global CURRENT_SEGMENTS, SEGMENT_DURATIONS, RAM_CACHE, TOTAL_CACHE_BYTES
        
        parsed = urllib.parse.urlparse(self.path)
        host_hdr = self.headers.get('Host', f'127.0.0.1:{PORT}')

        # 0. UPnP Device & Service Descriptions for DLNA
        if parsed.path == '/upnp/desc.xml':
            desc_xml = soberano_dlna.get_device_desc_xml(host_hdr).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/xml; charset=utf-8')
            self.send_header('Content-Length', str(len(desc_xml)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(desc_xml)
            return

        if parsed.path == '/upnp/cds_scpd.xml':
            cds_xml = soberano_dlna.get_cds_scpd_xml().encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/xml; charset=utf-8')
            self.send_header('Content-Length', str(len(cds_xml)))
            self.end_headers()
            if not head_only:
                self.safe_write(cds_xml)
            return

        if parsed.path == '/upnp/cms_scpd.xml':
            cms_xml = soberano_dlna.get_cms_scpd_xml().encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/xml; charset=utf-8')
            self.send_header('Content-Length', str(len(cms_xml)))
            self.end_headers()
            if not head_only:
                self.safe_write(cms_xml)
            return

        # 1. Serve Apple TV Hub UI directly for LG Smart TV & Safari
        if parsed.path in ('/appletv', '/tv'):
            appletv_path = os.path.join(WEB_DIR, 'appletv_launcher.html')
            if os.path.exists(appletv_path):
                with open(appletv_path, 'rb') as f:
                    tv_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(tv_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(tv_bytes)
                return

        # 1. Serve iPad Web UI directly
        if parsed.path in ('/ipad', '/tablet', '/ipad_vault.html'):
            ipad_path = os.path.join(WEB_DIR, 'ipad_vault.html')
            if os.path.exists(ipad_path):
                with open(ipad_path, 'rb') as f:
                    ipad_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(ipad_bytes)))
                self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
                self.send_header('Pragma', 'no-cache')
                self.send_header('Expires', '0')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(ipad_bytes)
                return

        # 1a-hls. Serve local hls.min.js (eliminates HTTP 400 on /hls.min.js and /web/hls.min.js)
        if parsed.path in ('/hls.min.js', '/web/hls.min.js'):
            hls_js_path = os.path.join(WEB_DIR, 'hls.min.js')
            if os.path.exists(hls_js_path):
                with open(hls_js_path, 'rb') as f:
                    js_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'application/javascript; charset=utf-8')
                self.send_header('Content-Length', str(len(js_bytes)))
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(js_bytes)
                return

        # 1b. Serve PWA Manifest
        if parsed.path == '/manifest.json':
            manifest_path = os.path.join(WEB_DIR, 'manifest.json')
            if os.path.exists(manifest_path):
                with open(manifest_path, 'rb') as f:
                    m_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'application/manifest+json; charset=utf-8')
                self.send_header('Content-Length', str(len(m_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(m_bytes)
                return

        # 1b-sw. Serve Permanent Offline-First Service Worker (/sw.js) for iOS Home Screen App
        if parsed.path == '/sw.js':
            sw_code = """const CACHE_NAME = 'soberano-ios-native-v6';
const CORE_ASSETS = ['/app', '/manifest.json'];

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => Promise.all(
            keys.map((k) => k !== CACHE_NAME ? caches.delete(k) : null)
        )).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    // JAMAS interceptar el instalador .mobileconfig ni el portal /ios
    if (url.pathname.endsWith('.mobileconfig') || url.pathname === '/ios' || url.pathname === '/iphone' || url.pathname === '/qr') {
        return;
    }
    if (url.pathname === '/app' || url.pathname === '/manifest.json') {
        event.respondWith(
            caches.open(CACHE_NAME).then(async (cache) => {
                const cached = await cache.match(url.pathname) || await cache.match('/app');
                const bgUpdate = fetch(event.request).then((netResp) => {
                    if (netResp && netResp.status === 200 && netResp.type === 'basic') {
                        cache.put(url.pathname, netResp.clone());
                    }
                    return netResp;
                }).catch(() => null);

                if (cached) {
                    return cached;
                }
                const netResp = await bgUpdate;
                if (netResp && netResp.status === 200) return netResp;
                return new Response('<h1>Cargando Soberano Hub...</h1>', { headers: { 'Content-Type': 'text/html' } });
            })
        );
    }
});
""".encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/javascript; charset=utf-8')
            self.send_header('Service-Worker-Allowed', '/')
            self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
            self.send_header('Content-Length', str(len(sw_code)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(sw_code)
            return

        # 1b-app. Serve Standalone Autonomous App (/app) cached permanently in iPhone Storage
        if parsed.path == '/app':
            app_path = os.path.join(IOS_DIR, 'SoberanoHub_Offline_iOS.html')
            if os.path.exists(app_path):
                with open(app_path, 'rb') as f:
                    app_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Cache-Control', 'no-cache')
                self.send_header('Content-Length', str(len(app_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(app_bytes)
                return

        # 1b-swift. Serve Native SwiftUI Standalone Package (.swiftpm.zip, .swift, & Autonomous HTML)
        if parsed.path in ('/download/SoberanoHub.swiftpm.zip', '/download/SoberanoHub.swift', '/download/SoberanoHub_Offline_iOS.html'):
            if parsed.path.endswith('.zip'):
                file_path = os.path.join(IOS_DIR, 'SoberanoHub_iOS.swiftpm.zip')
                content_type = 'application/zip'
                disp_name = 'SoberanoHub_iOS.swiftpm.zip'
            elif parsed.path.endswith('.html'):
                file_path = os.path.join(IOS_DIR, 'SoberanoHub_Offline_iOS.html')
                content_type = 'text/html; charset=utf-8'
                disp_name = 'SoberanoHub_Autonomo_iOS.html'
            else:
                file_path = os.path.join(IOS_DIR, 'AnimeVault_Standalone_iPad.swift')
                content_type = 'text/plain; charset=utf-8'
                disp_name = 'SoberanoHubApp.swift'
            if os.path.exists(file_path):
                with open(file_path, 'rb') as f:
                    f_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Disposition', f'attachment; filename="{disp_name}"')
                self.send_header('Content-Length', str(len(f_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(f_bytes)
                return

        # 1c. Apple MobileConfig Real Native iOS Installer (Official MIME application/x-apple-aspen-config)
        if parsed.path in ('/install.mobileconfig', '/app.mobileconfig', '/instalar.mobileconfig'):
            host_header = self.headers.get('Host', 'visitor-cloudy-dsc-guided.trycloudflare.com')
            if 'trycloudflare.com' in host_header:
                target_url = f"https://{host_header}/app"
            else:
                target_url = "https://visitor-cloudy-dsc-guided.trycloudflare.com/app"
            payload_uuid = "F8A9475A-5B69-42F7-A6D1-99E5317E3F88"
            profile_uuid = "A4B50614-822E-4D3B-9876-11607994E777"
            
            mobileconfig = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>PayloadContent</key>
    <array>
        <dict>
            <key>FullScreen</key>
            <true/>
            <key>IsRemovable</key>
            <true/>
            <key>Label</key>
            <string>Soberano Hub</string>
            <key>PayloadDescription</key>
            <string>Instala Soberano Hub en pantalla completa con cache interno</string>
            <key>PayloadDisplayName</key>
            <string>Soberano Hub</string>
            <key>PayloadIdentifier</key>
            <string>com.soberano.hub.ios.webclip.v6</string>
            <key>PayloadType</key>
            <string>com.apple.webClip.managed</string>
            <key>PayloadUUID</key>
            <string>{payload_uuid}</string>
            <key>PayloadVersion</key>
            <integer>1</integer>
            <key>Precomposed</key>
            <true/>
            <key>URL</key>
            <string>{target_url}</string>
        </dict>
    </array>
    <key>PayloadDescription</key>
    <string>Instalador Directo de Soberano Hub para iOS (Funciona sin Mac).</string>
    <key>PayloadDisplayName</key>
    <string>Soberano Hub — Instalador iOS</string>
    <key>PayloadIdentifier</key>
    <string>com.soberano.hub.ios.profile.v6</string>
    <key>PayloadOrganization</key>
    <string>Soberano Hub</string>
    <key>PayloadRemovalDisallowed</key>
    <false/>
    <key>PayloadType</key>
    <string>Configuration</string>
    <key>PayloadUUID</key>
    <string>{profile_uuid}</string>
    <key>PayloadVersion</key>
    <integer>1</integer>
</dict>
</plist>"""
            cfg_bytes = mobileconfig.encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/x-apple-aspen-config')
            self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
            self.send_header('Content-Length', str(len(cfg_bytes)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(cfg_bytes)
            return

        # 1d. iPhone & iPad Direct Native Installer Portal (Zero Swift Playgrounds)
        if parsed.path in ('/iphone', '/qr', '/ios'):
            https_origin = "https://visitor-cloudy-dsc-guided.trycloudflare.com"
            config_url = "/instalar.mobileconfig"
            app_url = "/app"
            
            html = f"""<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
    <meta name="apple-mobile-web-app-title" content="Soberano Hub">
    <title>Soberano Hub — Instalador Directo iOS</title>
    <link rel="manifest" href="/manifest.json">
    <link rel="apple-touch-icon" href="https://cdn.jkdesa.com/assets/images/animes/image/ninja-kamui.jpg">
    <style>
        :root {{
            --bg: #07090e;
            --card-bg: rgba(22, 27, 34, 0.88);
            --border: rgba(255, 255, 255, 0.12);
            --accent: #007aff;
            --accent-glow: rgba(0, 122, 255, 0.4);
        }}
        * {{ margin: 0; padding: 0; box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif; }}
        body {{
            background: radial-gradient(circle at 50% 15%, #161f30 0%, var(--bg) 75%);
            color: #ffffff;
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
        }}
        .card {{
            background: var(--card-bg);
            backdrop-filter: blur(28px);
            -webkit-backdrop-filter: blur(28px);
            border: 1px solid var(--border);
            border-radius: 28px;
            padding: 32px 24px;
            max-width: 440px;
            width: 100%;
            text-align: center;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.75);
        }}
        .app-icon {{
            width: 86px;
            height: 86px;
            border-radius: 20px;
            box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.15);
            margin: 0 auto 14px;
            object-fit: cover;
        }}
        .badge-top {{
            display: inline-block;
            background: rgba(46, 160, 67, 0.22);
            color: #3fb950;
            border: 1px solid rgba(63, 185, 80, 0.45);
            font-size: 11px;
            font-weight: 700;
            padding: 4px 11px;
            border-radius: 999px;
            margin-bottom: 10px;
        }}
        h1 {{ font-size: 25px; font-weight: 800; margin-bottom: 6px; letter-spacing: -0.5px; }}
        p.subtitle {{ color: #8b949e; font-size: 13.5px; margin-bottom: 22px; line-height: 1.45; }}
        .btn-group {{ display: flex; flex-direction: column; gap: 12px; }}
        .btn {{
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            width: 100%;
            padding: 16px 18px;
            border-radius: 16px;
            font-size: 15.5px;
            font-weight: 700;
            text-decoration: none;
            cursor: pointer;
            border: none;
        }}
        .btn-primary {{
            background: var(--accent);
            color: #ffffff;
            box-shadow: 0 6px 22px var(--accent-glow);
        }}
        .btn-secondary {{
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            border: 1px solid rgba(255, 255, 255, 0.15);
            font-size: 14px;
            padding: 13px;
        }}
        .steps {{
            margin-top: 22px;
            text-align: left;
            background: rgba(0, 0, 0, 0.35);
            padding: 16px;
            border-radius: 16px;
            font-size: 13px;
            color: #c9d1d9;
            line-height: 1.55;
            border: 1px solid rgba(255,255,255,0.06);
        }}
        .steps ol {{ padding-left: 18px; margin-top: 6px; }}
        .steps li {{ margin-bottom: 6px; }}
    </style>
</head>
<body>
    <div class="card">
        <img class="app-icon" src="https://cdn.jkdesa.com/assets/images/animes/image/ninja-kamui.jpg" alt="Icon">
        <div><span class="badge-top">Instalador Directo iOS v6 • Sin Swift Playgrounds</span></div>
        <h1>Soberano Hub</h1>
        <p class="subtitle">Instala el icono nativo en tu iPhone/iPad. Se guarda en la memoria flash de tu dispositivo para funcionar con tu Mac apagado.</p>

        <div class="btn-group">
            <a href="{config_url}" class="btn btn-primary">
                <span>📲</span> 1. Descargar Perfil Instalador (Ajustes)
            </a>
            <a href="{app_url}" class="btn btn-secondary">
                <span>⚡</span> 2. O abrir App y dar "Agregar a inicio"
            </a>
        </div>

        <div class="steps">
            <strong style="color:#fff;">Dos formas de instalarla (ambas funcionan sin PC):</strong>
            <ol>
                <li><strong>Con Instalador de Perfil:</strong> Toca el botón azul arriba ➔ pulsa <strong>Permitir</strong> ➔ ve a <strong>Ajustes ➔ Perfil descargado ➔ Instalar</strong>.</li>
                <li><strong>Sin pasar por Ajustes (Más rápido):</strong> Toca el segundo botón <em>"Abrir App"</em> y en la barra de Safari toca <strong>Compartir [↑] ➔ Agregar a inicio</strong>.</li>
                <li>Abre el icono <strong>Soberano Hub</strong> una vez hasta ver el aviso verde <em>"✅ GUARDADA EN IPHONE"</em> y ya podrás apagar tu Mac.</li>
            </ol>
        </div>
    </div>
    <script>
        if ('serviceWorker' in navigator) {{
            navigator.serviceWorker.getRegistrations().then((regs) => {{
                for (let r of regs) {{
                    if (!r.scope.endsWith('/app')) r.unregister();
                }}
            }}).catch(() => {{}});
        }}
    </script>
</body>
</html>"""
            html_bytes = html.encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(html_bytes)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(html_bytes)
            return

        # 1b-2. Serve Subtitle Playlist & WebVTT (Soberano Virtual HLS Subtitles)
        if parsed.path == '/sub_playlist.m3u8':
            params = urllib.parse.parse_qs(parsed.query)
            sub_name = params.get('sub', [''])[0]
            offset_val = params.get('offset', ['0'])[0]
            base_url = get_base_url(self.headers)
            offset_param = f"&offset={offset_val}" if offset_val != '0' else ""
            m3u8_content = (
                "#EXTM3U\n"
                "#EXT-X-VERSION:3\n"
                "#EXT-X-TARGETDURATION:10800\n"
                "#EXT-X-MEDIA-SEQUENCE:0\n"
                "#EXT-X-PLAYLIST-TYPE:VOD\n"
                "#EXTINF:10800.000,\n"
                f"{base_url}/subtitles/{sub_name}?v=1{offset_param}\n"
                "#EXT-X-ENDLIST\n"
            )
            m_bytes = m3u8_content.encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Content-Length', str(len(m_bytes)))
            self.end_headers()
            if not head_only:
                self.safe_write(m_bytes)
            return

        if parsed.path.startswith('/subtitles/'):
            sub_file = os.path.basename(parsed.path)
            sub_path = os.path.join(SUBTITLES_DIR, sub_file)
            if os.path.exists(sub_path):
                with open(sub_path, 'r', encoding='utf-8', errors='ignore') as f:
                    vtt_text = f.read()

                # Revisar si se solicita desplazamiento de offset (?offset=1.5 o ?offset_ms=1500)
                sub_params = urllib.parse.parse_qs(parsed.query)
                offset_sec = 0.0
                if 'offset' in sub_params:
                    try:
                        offset_sec = float(sub_params['offset'][0])
                    except ValueError:
                        pass
                elif 'offset_ms' in sub_params:
                    try:
                        offset_sec = float(sub_params['offset_ms'][0]) / 1000.0
                    except ValueError:
                        pass

                if offset_sec != 0.0:
                    vtt_text = shift_vtt_content(vtt_text, offset_sec)
                elif 'X-TIMESTAMP-MAP' not in vtt_text:
                    vtt_text = 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n' + vtt_text.replace('WEBVTT\n', '').replace('WEBVTT\r\n', '').strip()

                vtt_bytes = vtt_text.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/vtt; charset=utf-8')
                self.send_header('Content-Length', str(len(vtt_bytes)))
                self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
                self.send_header('Pragma', 'no-cache')
                self.send_header('Expires', '0')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(vtt_bytes)
                return
            else:
                self.send_response(404)
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(b'Subtitle not found')
                return

        # 1c. Universal Scraper API Routes ($0 RAM Pipeline)
        if parsed.path == '/api/search':
            params = urllib.parse.parse_qs(parsed.query)
            q = params.get('q', [''])[0]
            results = search_jkanime(q) if q else []
            body = json.dumps(results).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        if parsed.path == '/api/popular':
            results = get_popular_jkanime()
            body = json.dumps(results).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        if parsed.path == '/api/recent':
            results = get_recent_jkanime()
            body = json.dumps(results).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        if parsed.path == '/api/anime':
            params = urllib.parse.parse_qs(parsed.query)
            slug = params.get('slug', [''])[0]
            info = get_anime_info(slug) if slug else {}
            body = json.dumps(info).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        if parsed.path == '/api/stream_info':
            params = urllib.parse.parse_qs(parsed.query)
            slug = params.get('slug', [''])[0]
            ep = params.get('ep', [1])[0]
            base_url = get_base_url(self.headers)
            stream_data = get_episode_stream_data(slug, int(ep), base_url) if slug else {'slug': '', 'episode': ep, 'servers': []}
            body = json.dumps(stream_data).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Pragma', 'no-cache')
            self.send_header('Expires', '0')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        if parsed.path == '/api/prebuffer':
            params = urllib.parse.parse_qs(parsed.query)
            slug = params.get('slug', [''])[0]
            ep = params.get('ep', [1])[0]
            try:
                ep_int = int(ep)
            except Exception:
                ep_int = 1
            if slug:
                threading.Thread(target=prebuffer_stream, args=(slug, ep_int), daemon=True).start()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(b'{"status":"prebuffering_initiated"}')
            return

        if parsed.path == '/api/catalog':
            params = urllib.parse.parse_qs(parsed.query)
            p = params.get('p', ['1'])[0]
            filtro = params.get('filtro', ['popularidad'])[0]
            genero = params.get('genero', [''])[0]
            tipo = params.get('tipo', [''])[0]
            estado = params.get('estado', [''])[0]
            cat_data = get_catalog_page(p=p, filtro=filtro, genero=genero, tipo=tipo, estado=estado)
            body = json.dumps(cat_data).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'public, max-age=1800')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            if not head_only:
                self.safe_write(body)
            return

        # 1c-2. TMDB Global Catalog Proxy (Movies & TV Series)
        if parsed.path.startswith('/api/tmdb/'):
            subpath = parsed.path[len('/api/tmdb/'):]
            query_dict = urllib.parse.parse_qs(parsed.query)
            data_bytes = fetch_tmdb_proxy(subpath, query_dict)
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data_bytes)))
            self.send_header('Cache-Control', 'public, max-age=1800')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(data_bytes)
            return

        # 1c-3. Auto Spanish Subtitles (Movies & TV Series)
        if parsed.path == '/api/subtitles/auto':
            params = urllib.parse.parse_qs(parsed.query)
            tmdb_id = params.get('tmdb_id', [''])[0]
            media_type = params.get('type', ['movie'])[0]
            try:
                season = int(params.get('season', ['1'])[0])
            except (ValueError, TypeError):
                season = 1
            try:
                episode = int(params.get('episode', ['1'])[0])
            except (ValueError, TypeError):
                episode = 1

            sub_path = get_spanish_sub(tmdb_id, media_type, season, episode) if tmdb_id else None
            if sub_path:
                resp_obj = {
                    'status': 'ok',
                    'url': sub_path,
                    'label': 'Español',
                    'lang': 'es'
                }
            else:
                resp_obj = {'status': 'none', 'message': 'No Spanish subtitles found'}

            resp_bytes = json.dumps(resp_obj).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('Cache-Control', 'public, max-age=3600')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(resp_bytes)
            return

        # 1c-4. Resolve TMDB Stream & Subtitles ($0 API, Ad-Free Pipeline)
        if parsed.path == '/api/resolve_tmdb':
            params = urllib.parse.parse_qs(parsed.query)
            tmdb_id = params.get('id', params.get('tmdb_id', ['']))[0]
            media_type = params.get('type', ['movie'])[0]
            try:
                season = int(params.get('s', params.get('season', ['1']))[0])
            except (ValueError, TypeError):
                season = 1
            try:
                episode = int(params.get('e', params.get('episode', ['1']))[0])
            except (ValueError, TypeError):
                episode = 1

            is_tv = media_type == 'tv' or (season is not None and episode is not None and media_type != 'movie')
            base_url = get_base_url(self.headers)

            # Ejecución paralela de alta velocidad (Zero-Latency Parallel Pipeline)
            fut_stream = TMDB_EXECUTOR.submit(resolve_direct_tmdb_stream, tmdb_id, media_type, season, episode)
            fut_sub = TMDB_EXECUTOR.submit(get_spanish_sub, tmdb_id, media_type, season, episode) if tmdb_id else None

            direct_stream_obj = None
            try:
                direct_stream_obj = fut_stream.result(timeout=6.0)
            except Exception as e_st:
                logger.warning(f"[resolve_tmdb] Error en fut_stream: {e_st}")

            sub_path = None
            if fut_sub:
                try:
                    # Timeout estricto de 700ms para subtítulos; el video nunca se frena esperando subtítulos
                    sub_path = fut_sub.result(timeout=0.7)
                except Exception:
                    # Si la descarga de subtítulos toma más tiempo, anticipamos la ruta donde se guardará
                    sub_filename = f"auto_{media_type}_{tmdb_id}_{season}_{episode}.vtt"
                    sub_path = f"/subtitles/{sub_filename}"

            direct_stream_url = None
            if direct_stream_obj and direct_stream_obj.get('master_url'):
                master_url = direct_stream_obj['master_url']
                quoted_master = urllib.parse.quote(master_url, safe='')
                direct_stream_url = f"{base_url}/stream.m3u8?url={quoted_master}&tmdb_id={tmdb_id}&type={media_type}&s={season}&e={episode}"
                # Pre-warming de HLS en RAM (CHUNK_CACHE) en segundo plano
                TMDB_EXECUTOR.submit(prebuffer_tmdb_hls, master_url, base_url, tmdb_id)

            # Lista priorizada de servidores 100% nativos (CERO iframes de terceros)
            servers = []
            if direct_stream_url:
                servers.append({
                    'id': 'direct_native',
                    'name': '⚡ Stream Nativo (0 Anuncios • AVPlayer)',
                    'url': direct_stream_url,
                    'clean': True,
                    'native': True
                })

            resp_obj = {
                'status': 'ok' if direct_stream_url else 'not_found',
                'tmdb_id': tmdb_id,
                'type': media_type,
                'season': season,
                'episode': episode,
                'subtitle_url': sub_path,
                'has_hls_subs': True,
                'direct_stream_url': direct_stream_url,
                'servers': servers
            }
            resp_bytes = json.dumps(resp_obj).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('Cache-Control', 'public, max-age=1800')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(resp_bytes)
            return

        # 1d. Serve Mushoku / AnimeVault Web UI directly
        if parsed.path in ('/', '/index.html', '/mushoku'):
            html_path = os.path.join(WEB_DIR, 'ipad_vault.html')
            if os.path.exists(html_path):
                with open(html_path, 'rb') as f:
                    html_bytes = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(html_bytes)))
                self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
                self.send_header('Pragma', 'no-cache')
                self.send_header('Expires', '0')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                if not head_only:
                    self.safe_write(html_bytes)
                return

        # 1. Health Status
        if parsed.path == '/status':
            st_bytes = b'{"status":"ok","buffer":"DYNAMIC_FORWARD_RAM"}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(st_bytes)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            if not head_only:
                self.safe_write(st_bytes)
            return

        # 2. Real-Time RAM Metrics for UI Progress
        if parsed.path == '/stats':
            with CACHE_LOCK:
                total_segs = len(CURRENT_SEGMENTS)
                curr_idx = CURRENT_PLAY_INDEX
                cached_segs_count = len(RAM_CACHE)
                total_b = TOTAL_CACHE_BYTES
                
                total_duration_sec = sum(SEGMENT_DURATIONS.get(s, 6.0) for s in CURRENT_SEGMENTS) if total_segs > 0 else 0.0
                current_time_sec = sum(SEGMENT_DURATIONS.get(s, 6.0) for s in CURRENT_SEGMENTS[:curr_idx]) if total_segs > 0 else 0.0
                
                ahead_cached_segs = [s for s in CURRENT_SEGMENTS[curr_idx:] if s in RAM_CACHE]
                ahead_cached_count = len(ahead_cached_segs)
                ahead_buffered_sec = sum(SEGMENT_DURATIONS.get(s, 6.0) for s in ahead_cached_segs)
                
                cached_indices = [i for i, s in enumerate(CURRENT_SEGMENTS) if s in RAM_CACHE]
                if cached_indices:
                    max_cached_idx = max(cached_indices)
                    furthest_sec = sum(SEGMENT_DURATIONS.get(CURRENT_SEGMENTS[i], 6.0) for i in range(max_cached_idx + 1))
                    buffered_end_sec = max(current_time_sec + ahead_buffered_sec, furthest_sec)
                else:
                    buffered_end_sec = current_time_sec + ahead_buffered_sec
                        
                buffered_mb = round(total_b / (1024 * 1024), 1)
                pct = min(100.0, round((buffered_end_sec / max(1.0, total_duration_sec)) * 100, 1)) if total_duration_sec > 0 else 0.0
                is_prefetch = IS_PREFETCHING

            resp_bytes = (
                f'{{"cached_segments":{cached_segs_count},'
                f'"total_segments":{total_segs},'
                f'"current_index":{curr_idx},'
                f'"ahead_segments":{ahead_cached_count},'
                f'"buffered_seconds":{round(ahead_buffered_sec, 1)},'
                f'"buffered_end_seconds":{round(buffered_end_sec, 1)},'
                f'"current_time_seconds":{round(current_time_sec, 1)},'
                f'"total_duration_seconds":{round(total_duration_sec, 1)},'
                f'"buffered_mb":{buffered_mb},'
                f'"buffer_pct":{pct},'
                f'"is_prefetching":{str(is_prefetch).lower()}}}'
            ).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(resp_bytes)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Pragma', 'no-cache')
            self.send_header('Expires', '0')
            self.end_headers()
            if not head_only:
                self.safe_write(resp_bytes)
            return

        # 3. Proxy Handler
        params = urllib.parse.parse_qs(parsed.query)
        target_url = params.get('url', [None])[0]
        req_slug = params.get('slug', [''])[0]
        req_ep = params.get('ep', [''])[0]

        if not target_url:
            self.send_response(400)
            self.end_headers()
            if not head_only:
                self.safe_write(b'Missing ?url= parameter')
            return

        # 4. DLNA Video Stream Handler for LG webOS TV (Consensus-Approved Zero-Lag Pipeline)
        if parsed.path.startswith('/dlna/play'):
            m3u8_target = target_url
            extracted_segs = []
            extracted_durations = {}

            # Helper to fetch and parse m3u8 playlist
            def parse_m3u8_playlist(pl_url):
                segs, durs = [], {}
                try:
                    req_p = urllib.request.Request(pl_url, headers=HEADERS)
                    with urllib.request.urlopen(req_p, timeout=6) as r_p:
                        raw_pl = r_p.read().decode('utf-8', errors='ignore')
                    if '#EXT-X-STREAM-INF' in raw_pl:
                        for line in raw_pl.splitlines():
                            line_s = line.strip()
                            if line_s and not line_s.startswith('#'):
                                var_url = urllib.parse.urljoin(pl_url, line_s)
                                return parse_m3u8_playlist(var_url)
                    cur_d = 6.0
                    for line in raw_pl.splitlines():
                        line_s = line.strip()
                        if line_s.startswith('#EXTINF:'):
                            try:
                                cur_d = float(line_s.split(':')[1].split(',')[0].strip())
                            except Exception:
                                cur_d = 6.0
                        elif line_s and not line_s.startswith('#'):
                            s_url = urllib.parse.urljoin(pl_url, line_s)
                            segs.append(s_url)
                            durs[s_url] = cur_d
                            cur_d = 6.0
                except Exception:
                    pass
                return segs, durs

            # Fast in-memory cache lookup for playlist metadata (Instant < 1ms response)
            extracted_segs = None
            extracted_durations = {}
            total_duration = 1440.0
            virtual_size = 432000000
            m3u8_target = ""

            with CACHE_LOCK:
                if target_url in PLAYLIST_METADATA_CACHE:
                    extracted_segs, extracted_durations, total_duration, virtual_size, m3u8_target = PLAYLIST_METADATA_CACHE[target_url]

            # 1. Try extracting m3u8 from target_url if not cached
            if not extracted_segs:
                if 'jkplayer' in target_url:
                    try:
                        req = urllib.request.Request(target_url, headers=get_headers_for_url(target_url))
                        content = urllib.request.urlopen(req, timeout=4).read().decode('utf-8', errors='ignore')
                        m = re.search(r'url:\s*["\']([^"\']+\.m3u8[^"\']*)["\']', content)
                        if not m:
                            m = re.search(r'<source\s+[^>]*src=["\']([^"\']+\.m3u8[^"\']*)["\']', content)
                        if not m:
                            m = re.search(r'["\'](https?://[^"\']+\.m3u8[^"\']*)["\']', content)
                        if m:
                            m3u8_target = m.group(1)
                            extracted_segs, extracted_durations = parse_m3u8_playlist(m3u8_target)
                    except Exception:
                        pass
                elif '.m3u8' in target_url:
                    m3u8_target = target_url
                    extracted_segs, extracted_durations = parse_m3u8_playlist(target_url)

                # 2. Fast JIT fallback: Scrape fresh live jkplayer URL if token expired
                if not extracted_segs and parsed.path.startswith('/dlna/play_'):
                    try:
                        parts = parsed.path.split('?')[0].replace('/dlna/play_', '').replace('.ts', '').replace('.mp4', '').split('_')
                        if len(parts) >= 3:
                            a_idx, s_idx, ep_idx = int(parts[0]), int(parts[1]), int(parts[2])
                            lib = soberano_dlna.load_anime_library()
                            if a_idx < len(lib):
                                anime = lib[a_idx]
                                seasons = anime.get('seasons', [])
                                if s_idx < len(seasons):
                                    season = seasons[s_idx]
                                    eps = season.get('episodes', [])
                                    if ep_idx < len(eps):
                                        ep_obj = eps[ep_idx]
                                        ep_num = ep_obj.get('episode', ep_idx + 1)
                                        fresh_url = fetch_fresh_jkplayer_url(anime.get('id', ''), season.get('id', ''), ep_num)
                                        if fresh_url:
                                            req_f = urllib.request.Request(fresh_url, headers=HEADERS)
                                            content_f = urllib.request.urlopen(req_f, timeout=5).read().decode('utf-8', errors='ignore')
                                            m_f = re.search(r'url:\s*["\']([^"\']+\.m3u8[^"\']*)["\']', content_f)
                                            if not m_f:
                                                m_f = re.search(r'["\'](https?://[^"\']+\.m3u8[^"\']*)["\']', content_f)
                                            if m_f:
                                                m3u8_target = m_f.group(1)
                                                extracted_segs, extracted_durations = parse_m3u8_playlist(m3u8_target)
                    except Exception:
                        pass

                if extracted_segs:
                    total_duration = max(60.0, sum(extracted_durations.values()))
                    virtual_size = (int(total_duration * 300000) // 188) * 188
                    with CACHE_LOCK:
                        PLAYLIST_METADATA_CACHE[target_url] = (extracted_segs, extracted_durations, total_duration, virtual_size, m3u8_target)

            # Optimize TCP Send Buffer (4MB) & disable Nagle for zero-jitter streaming
            try:
                import socket
                self.request.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 * 1024 * 1024)
                self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass

            if not extracted_segs:
                self.send_response(404)
                self.end_headers()
                return

            # Parse Seeking Headers: Range (bytes) and TimeSeekRange.dlna.org (NPT time)
            range_hdr = self.headers.get('Range', '')
            time_seek_hdr = self.headers.get('TimeSeekRange.dlna.org', '')
            try:
                with open('/tmp/soberano_debug.log', 'a') as f_dbg:
                    f_dbg.write(f"[{time.strftime('%H:%M:%S')}] {parsed.path} | Range: '{range_hdr}' | TimeSeek: '{time_seek_hdr}' | UA: '{self.headers.get('User-Agent','')}'\n")
            except Exception:
                pass
            is_partial = False
            start_byte = 0
            end_byte = virtual_size - 1
            seek_npt_sec = 0.0

            if time_seek_hdr:
                m_npt = re.search(r'npt=([0-9:.]+)', time_seek_hdr)
                if m_npt:
                    raw_npt = m_npt.group(1)
                    if ':' in raw_npt:
                        p_parts = [float(x) for x in raw_npt.split(':')]
                        if len(p_parts) == 3:
                            seek_npt_sec = p_parts[0] * 3600 + p_parts[1] * 60 + p_parts[2]
                        elif len(p_parts) == 2:
                            seek_npt_sec = p_parts[0] * 60 + p_parts[1]
                    else:
                        seek_npt_sec = float(raw_npt)
                    is_partial = True

            has_explicit_end = False
            if range_hdr:
                m_r = re.search(r'bytes=(\d+)-(\d*)', range_hdr)
                if m_r:
                    start_byte = int(m_r.group(1))
                    if m_r.group(2) and m_r.group(2).strip():
                        end_byte = min(virtual_size - 1, int(m_r.group(2)))
                        has_explicit_end = True
                    is_partial = True
                    if not time_seek_hdr and virtual_size > 0:
                        seek_npt_sec = (start_byte / virtual_size) * total_duration

            # Binary / Accumulative resolution of start_seg_idx
            start_seg_idx = 0
            if is_partial and seek_npt_sec > 0:
                acc_t = 0.0
                for i, s_u in enumerate(extracted_segs):
                    d_val = extracted_durations.get(s_u, 6.0)
                    if acc_t + d_val > seek_npt_sec:
                        start_seg_idx = i
                        break
                    acc_t += d_val
                # Align start_byte to MPEG-TS packet boundary at target segment if Range wasn't explicit
                if not range_hdr:
                    start_byte = (int((acc_t / max(1.0, total_duration)) * virtual_size) // 188) * 188

            content_len = max(0, end_byte - start_byte + 1)
            status_code = 206 if is_partial else 200

            self.send_response(status_code)
            self.send_header('Content-Type', 'video/mp2t')
            self.send_header('Accept-Ranges', 'bytes')
            if status_code == 206:
                self.send_header('Content-Range', f'bytes {start_byte}-{end_byte}/{virtual_size}')
            self.send_header('Content-Length', str(content_len))
            self.send_header('transferMode.dlna.org', 'Streaming')
            self.send_header('contentFeatures.dlna.org', 'DLNA.ORG_PN=AVC_TS_HP_HD_AAC;DLNA.ORG_OP=11;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000')
            if time_seek_hdr:
                def fmt_npt(s):
                    return f"{int(s//3600):02d}:{int((s%3600)//60):02d}:{int(s%60):02d}.000"
                self.send_header('TimeSeekRange.dlna.org', f'npt={fmt_npt(seek_npt_sec)}-{fmt_npt(total_duration)}/{fmt_npt(total_duration)}')
            self.send_header('Connection', 'close')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            try:
                self.wfile.flush()
            except Exception:
                pass

            if head_only:
                return

            # UNIVERSAL PROBE DETECTION: Any request asking for < 4MB is an inspection probe (RFC 9110)
            is_probe = (content_len < 4 * 1024 * 1024)

            if not is_probe:
                # FULL PLAYBACK / ACTIVE STREAM:
                with CACHE_LOCK:
                    ACTIVE_PLAYLIST_ID = m3u8_target
                    CURRENT_SEGMENTS = extracted_segs
                    SEGMENT_DURATIONS = extracted_durations
                    CURRENT_PLAY_INDEX = start_seg_idx
                WAKE_EVENT.set()

                # PRE-BUFFERING at seek position: download first 4 segments in parallel
                pre_count = min(4, len(extracted_segs) - start_seg_idx)
                needed_initial = []
                with CACHE_LOCK:
                    for s in extracted_segs[start_seg_idx : start_seg_idx + pre_count]:
                        if s not in RAM_CACHE:
                            needed_initial.append(s)
                if needed_initial:
                    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as init_pool:
                        list(init_pool.map(download_one_segment, needed_initial))

            # STRICT CLAMPING: Budget MUST exactly match declared Content-Length (Zero Framing Overflow)
            bytes_budget = content_len
            bytes_sent = 0

            # Slicing offset within start segment
            if start_seg_idx == 0:
                skip_bytes = start_byte if start_byte > 0 else 0
            elif start_seg_idx == len(extracted_segs) - 1 and is_probe:
                # Tail probe near EOF (e.g. last 940 bytes): align to tail of the last segment
                skip_bytes = -1
            else:
                skip_bytes = 0

            # Stream segments with exact byte offset slicing and refcounted pin protection (S6: 0 pin leaks)
            for idx in range(start_seg_idx, len(extracted_segs)):
                if bytes_budget is not None and bytes_sent >= bytes_budget:
                    break
                seg_url = extracted_segs[idx]
                next_seg_url = extracted_segs[idx + 1] if (idx + 1 < len(extracted_segs)) else None
                with CACHE_LOCK:
                    if not is_probe:
                        CURRENT_PLAY_INDEX = idx
                        WAKE_EVENT.set()
                    pin_segment_locked(seg_url)
                    if next_seg_url:
                        pin_segment_locked(next_seg_url)
                    cached = RAM_CACHE.get(seg_url)

                try:
                    if not cached:
                        for _ in range(40):
                            time.sleep(0.05)
                            with CACHE_LOCK:
                                cached = RAM_CACHE.get(seg_url)
                            if cached:
                                break

                    if not cached:
                        download_one_segment(seg_url)
                        with CACHE_LOCK:
                            cached = RAM_CACHE.get(seg_url)

                    if cached:
                        seg_len = len(cached)
                        if skip_bytes == -1:
                            seg_start = max(0, seg_len - bytes_budget)
                            skip_bytes = 0
                        elif skip_bytes >= seg_len:
                            skip_bytes -= seg_len
                            continue
                        else:
                            seg_start = skip_bytes
                            skip_bytes = 0

                        data_to_send = cached[seg_start:]
                        if bytes_budget is not None and (bytes_sent + len(data_to_send)) > bytes_budget:
                            data_to_send = data_to_send[:bytes_budget - bytes_sent]

                        for off in range(0, len(data_to_send), CHUNK_SIZE):
                            chunk = data_to_send[off:off + CHUNK_SIZE]
                            self.wfile.write(chunk)
                            bytes_sent += len(chunk)
                            if bytes_budget is not None and bytes_sent >= bytes_budget:
                                break
                        self.wfile.flush()
                        if bytes_budget is not None and bytes_sent >= bytes_budget:
                            break
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    break
                finally:
                    with CACHE_LOCK:
                        unpin_segment_locked(seg_url)
                        if next_seg_url:
                            unpin_segment_locked(next_seg_url)

            # GRACEFUL TCP TERMINATION: Send TCP FIN (SHUT_WR) to prevent webOS reset on EOF
            try:
                import socket
                self.connection.shutdown(socket.SHUT_WR)
            except Exception:
                pass
            return

                # Check if requested URL is an AES-128 Encryption Key
        if 'enc.key' in target_url or target_url.endswith('.key') or '/storage/enc.key' in target_url:
            cached_key = None
            with CACHE_LOCK:
                cached_key = AES_KEY_CACHE.get(target_url)
            if not cached_key:
                try:
                    req_k = urllib.request.Request(target_url, headers=get_headers_for_url(target_url))
                    with urllib.request.urlopen(req_k, timeout=8) as r_k:
                        k_data = r_k.read()
                        if k_data and len(k_data) == 16:
                            cached_key = k_data
                            with CACHE_LOCK:
                                AES_KEY_CACHE[target_url] = cached_key
                except Exception as e_k:
                    logger.warning(f"[KeyFetch] Error fetching key {target_url}: {e_k}")

            if cached_key:
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Length', str(len(cached_key)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Access-Control-Allow-Headers', 'Range, Content-Type')
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.end_headers()
                if not head_only:
                    self.safe_write(cached_key)
                return

        # Check if requested URL is a WebVTT Subtitle file
        if target_url.endswith('.vtt') or '.vtt?' in target_url or 'type=subtitle' in target_url:
            try:
                req_vtt = urllib.request.Request(target_url, headers=get_headers_for_url(target_url))
                with urllib.request.urlopen(req_vtt, timeout=8) as r_vtt:
                    vtt_bytes = r_vtt.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/vtt; charset=utf-8')
                self.send_header('Content-Length', str(len(vtt_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.end_headers()
                if not head_only:
                    self.safe_write(vtt_bytes)
                return
            except Exception as e_vtt:
                logger.warning(f"[VTTFetch] Error: {e_vtt}")

        # Check if requested URL is a video segment in active playlist
        with CACHE_LOCK:
            is_segment = target_url in CURRENT_SEGMENTS
            if is_segment:
                idx = CURRENT_SEGMENTS.index(target_url)
                CURRENT_PLAY_INDEX = idx
                WAKE_EVENT.set()
                cached_data = RAM_CACHE.get(target_url)
            else:
                cached_data = RAM_CACHE.get(target_url)

        # Serve directly from RAM if available (< 1ms latency!)
        if cached_data:
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp2t')
            self.send_header('Content-Length', str(len(cached_data)))
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('X-Buffer-Source', 'RAM-INSTANT')
            self.end_headers()
            if not head_only:
                self.safe_write(cached_data)
            return

        # If it's a known segment but not in RAM yet, download immediately with high priority
        if is_segment:
            download_one_segment(target_url)
            with CACHE_LOCK:
                cached_data = RAM_CACHE.get(target_url)
            if cached_data:
                self.send_response(200)
                self.send_header('Content-Type', 'video/mp2t')
                self.send_header('Content-Length', str(len(cached_data)))
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('X-Buffer-Source', 'RAM-LIVE')
                self.end_headers()
                if not head_only:
                    self.safe_write(cached_data)
                return

        # Playlist Handling & Universal Stream Extraction Door
        raw_target_url = target_url
        if 'jkplayer' in target_url:
            extracted = None
            try:
                req_emb = urllib.request.Request(target_url, headers=HEADERS)
                content = urllib.request.urlopen(req_emb, timeout=4).read().decode('utf-8', errors='ignore')
                extracted = extract_stream_from_html(content)
            except Exception:
                pass
            
            if not extracted:
                t_m = re.search(r'[?&]t=([a-f0-9]{32})', target_url)
                if t_m and t_m.group(1) in DYNAMIC_STREAM_MAP:
                    s_slug, s_ep = DYNAMIC_STREAM_MAP[t_m.group(1)]
                    extracted = resolve_fresh_stream(s_slug, s_ep)
                elif req_slug and req_ep:
                    extracted = resolve_fresh_stream(req_slug, int(req_ep))
            
            if extracted:
                target_url = extracted
        elif ('jkanime.net/' in target_url and not target_url.endswith('.m3u8') and not '.m3u8?' in target_url and not target_url.endswith('.mp4')) or (req_slug and req_ep and not '.m3u8' in target_url and not '.ts' in target_url and not '.mp4' in target_url):
            # Universal Door: Auto-resolve stream if webpage URL or slug/ep was provided
            m_ep = re.search(r'jkanime\.net/([^/]+)/(\d+)', target_url)
            s_slug = m_ep.group(1) if m_ep else req_slug
            s_ep = int(m_ep.group(2)) if m_ep else (int(req_ep) if req_ep else 1)
            if s_slug:
                extracted = resolve_fresh_stream(s_slug, s_ep)
                if extracted:
                    target_url = extracted

        canonical_id = target_url.split('?')[0] if '.m3u8' in target_url else target_url

        base_url = get_base_url(self.headers)

        # Check if this playlist is ALREADY ACTIVE (Idempotent: do NOT clear RAM_CACHE! Release lock before I/O)
        dyn_bytes = None
        with CACHE_LOCK:
            if canonical_id == ACTIVE_PLAYLIST_ID and (MODIFIED_PLAYLIST_TEMPLATE or MODIFIED_PLAYLIST_BYTES):
                if MODIFIED_PLAYLIST_TEMPLATE:
                    dyn_bytes = MODIFIED_PLAYLIST_TEMPLATE.replace("{BASE_URL}", base_url).encode('utf-8')
                else:
                    dyn_bytes = MODIFIED_PLAYLIST_BYTES
        if dyn_bytes is not None:
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Content-Length', str(len(dyn_bytes)))
            self.end_headers()
            if not head_only:
                self.safe_write(dyn_bytes)
            return
        resp = None
        for attempt in range(2):
            try:
                req = urllib.request.Request(target_url, headers=get_headers_for_url(target_url))
                if self.headers.get('Range'):
                    req.add_header('Range', self.headers['Range'])
                timeout_val = 12 if attempt == 0 else 15
                resp = urllib.request.urlopen(req, timeout=timeout_val)
                break
            except Exception as e_fetch:
                print(f"[FETCH ERROR] target_url: {target_url} | error: {type(e_fetch)} {e_fetch}")
                if attempt == 0:
                    fresh = None
                    if req_slug and req_ep:
                        fresh = resolve_fresh_stream(req_slug, int(req_ep))
                    else:
                        fresh = get_fresh_stream_url(raw_target_url)
                    if fresh and fresh != target_url:
                        target_url = fresh
                        continue
                if attempt == 1:
                    # Fail-Safe Redirect: Return 302 directly to the URL so browser native media engine handles it
                    self._fail_safe_redirect(target_url)
                    return

        try:
            with resp:
                content_type = resp.headers.get('Content-Type', 'application/octet-stream')

                # M3U8 Playlist
                if 'mpegurl' in content_type.lower() or target_url.endswith('.m3u8') or '.m3u8?' in target_url:
                    raw_playlist = resp.read().decode('utf-8', errors='ignore')

                    # Check if Master Playlist
                    if '#EXT-X-STREAM-INF' in raw_playlist or '#EXT-X-MEDIA:' in raw_playlist:
                        lines = []
                        
                        # Extraer parámetros de contexto TMDB si vienen en la URL
                        req_tmdb_id = params.get('tmdb_id', [''])[0]
                        req_type = params.get('type', ['movie'])[0]
                        req_s = params.get('s', ['1'])[0]
                        req_e = params.get('e', ['1'])[0]

                        has_spanish_audio = any(k in raw_playlist for k in ('LANGUAGE="spa"', 'LANGUAGE="es"', 'NAME="Spanish"'))
                        has_english_audio = any(k in raw_playlist for k in ('LANGUAGE="eng"', 'LANGUAGE="en"', 'NAME="English"'))
                        audio_default_assigned = False

                        existing_sub_lines = [l for l in raw_playlist.splitlines() if l.strip().startswith('#EXT-X-MEDIA:') and 'TYPE=SUBTITLES' in l]
                        existing_es_subs = [l for l in existing_sub_lines if any(k in l for k in ('LANGUAGE="spa"', 'LANGUAGE="es"', 'NAME="Spanish"', 'rendition=spa', 'rendition=es', 'spa-'))]
                        has_spanish_subs = len(existing_es_subs) > 0

                        primary_es_line = None
                        if has_spanish_subs:
                            latam_candidates = [l for l in existing_es_subs if any(k in l.lower() for k in ('latin', 'latino', 'spa-la', 'es-419', 'spa-11', 'la'))]
                            primary_es_line = latam_candidates[0] if latam_candidates else existing_es_subs[0]

                        sub_default_assigned = False
                        en_sub_assigned = False
                        injected_virtual_sub = False

                        # Si no hay subtítulos en español nativos, lanzamos auto-alineación en segundo plano
                        if not has_spanish_subs and req_tmdb_id:
                            sub_file_check = os.path.join(SUBTITLES_DIR, f"auto_{req_type}_{req_tmdb_id}_{req_s}_{req_e}.vtt")
                            TMDB_EXECUTOR.submit(auto_align_sub_with_master, sub_file_check, raw_playlist, target_url)

                        for line in raw_playlist.splitlines():
                            line_s = line.strip()
                            if not line_s:
                                continue

                            # Rewriting Audio Tracks (Spanish preferred, English fallback, strictly one DEFAULT=YES)
                            if line_s.startswith('#EXT-X-MEDIA:') and 'TYPE=AUDIO' in line_s:
                                m_uri = re.search(r'URI=["\']([^"\']+)["\']', line_s)
                                if m_uri:
                                    raw_audio_uri = m_uri.group(1)
                                    full_audio_url = urllib.parse.urljoin(target_url, raw_audio_uri)
                                    proxied_audio_url = f"{base_url}/stream.m3u8?url={urllib.parse.quote(full_audio_url, safe='')}"
                                    line_mod = line_s.replace(f'URI="{raw_audio_uri}"', f'URI="{proxied_audio_url}"').replace(f"URI='{raw_audio_uri}'", f'URI="{proxied_audio_url}"')

                                    is_es = any(k in line_s for k in ('LANGUAGE="spa"', 'LANGUAGE="es"', 'NAME="Spanish"'))
                                    is_en = any(k in line_s for k in ('LANGUAGE="eng"', 'LANGUAGE="en"', 'NAME="English"'))

                                    if is_es and not audio_default_assigned:
                                        line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=YES', line_mod)
                                        line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=YES', line_mod)
                                        audio_default_assigned = True
                                    elif is_en and not audio_default_assigned and not has_spanish_audio:
                                        line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=YES', line_mod)
                                        line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=YES', line_mod)
                                        audio_default_assigned = True
                                    else:
                                        line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=NO', line_mod)
                                        line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=YES', line_mod)
                                    lines.append(line_mod)
                                else:
                                    lines.append(line)

                            # Rewriting Subtitle Tracks (Cero Duplicación: Estrictamente 1 DEFAULT=YES en Español)
                            elif line_s.startswith('#EXT-X-MEDIA:') and 'TYPE=SUBTITLES' in line_s:
                                is_es = any(k in line_s for k in ('LANGUAGE="spa"', 'LANGUAGE="es"', 'NAME="Spanish"', 'rendition=spa'))
                                is_en = any(k in line_s for k in ('LANGUAGE="eng"', 'LANGUAGE="en"', 'NAME="English"', 'rendition=eng'))

                                if is_es:
                                    m_uri = re.search(r'URI=["\']([^"\']+)["\']', line_s)
                                    if m_uri:
                                        raw_sub_uri = m_uri.group(1)
                                        full_sub_url = urllib.parse.urljoin(target_url, raw_sub_uri)
                                        proxied_sub_url = f"{base_url}/stream.m3u8?url={urllib.parse.quote(full_sub_url, safe='')}"
                                        line_mod = line_s.replace(f'URI="{raw_sub_uri}"', f'URI="{proxied_sub_url}"').replace(f"URI='{raw_sub_uri}'", f'URI="{proxied_sub_url}"')
                                        if line_s == primary_es_line and not sub_default_assigned:
                                            line_mod = re.sub(r'NAME=["\'][^"\']+["\']', 'NAME="Español (Latinoamérica)"', line_mod)
                                            line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=YES', line_mod)
                                            line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=YES', line_mod)
                                            line_mod = re.sub(r'FORCED=(YES|NO)', 'FORCED=NO', line_mod)
                                            sub_default_assigned = True
                                            lines.append(line_mod)
                                        else:
                                            line_mod = re.sub(r'NAME=["\'][^"\']+["\']', 'NAME="Español (Castellano)"', line_mod)
                                            line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=NO', line_mod)
                                            line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=NO', line_mod)
                                            line_mod = re.sub(r'FORCED=(YES|NO)', 'FORCED=NO', line_mod)
                                            lines.append(line_mod)
                                elif is_en and not en_sub_assigned:
                                    m_uri = re.search(r'URI=["\']([^"\']+)["\']', line_s)
                                    if m_uri:
                                        raw_sub_uri = m_uri.group(1)
                                        full_sub_url = urllib.parse.urljoin(target_url, raw_sub_uri)
                                        proxied_sub_url = f"{base_url}/stream.m3u8?url={urllib.parse.quote(full_sub_url, safe='')}"
                                        line_mod = line_s.replace(f'URI="{raw_sub_uri}"', f'URI="{proxied_sub_url}"').replace(f"URI='{raw_sub_uri}'", f'URI="{proxied_sub_url}"')
                                        line_mod = re.sub(r'DEFAULT=(YES|NO)', 'DEFAULT=NO', line_mod)
                                        line_mod = re.sub(r'AUTOSELECT=(YES|NO)', 'AUTOSELECT=NO', line_mod)
                                        line_mod = re.sub(r'FORCED=(YES|NO)', 'FORCED=NO', line_mod)
                                        lines.append(line_mod)
                                        en_sub_assigned = True
                                else:
                                    # Discard other languages to keep manifest lean
                                    pass

                            # Video Variants y Declaraciones STREAM-INF
                            elif line_s.startswith('#EXT-X-STREAM-INF'):
                                if not has_spanish_subs and req_tmdb_id and not injected_virtual_sub:
                                    sub_filename = f"auto_{req_type}_{req_tmdb_id}_{req_s}_{req_e}.vtt"
                                    virtual_sub_line = (
                                        f'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,LANGUAGE="spa",'
                                        f'URI="{base_url}/sub_playlist.m3u8?sub={sub_filename}"'
                                    )
                                    lines.append(virtual_sub_line)
                                    injected_virtual_sub = True

                                line_mod = line
                                if 'SUBTITLES=' in line_mod:
                                    line_mod = re.sub(r'SUBTITLES=["\'][^"\']+["\']', 'SUBTITLES="subs"', line_mod)
                                else:
                                    line_mod = line_mod + ',SUBTITLES="subs"'
                                lines.append(line_mod)
                            elif line_s and not line_s.startswith('#'):
                                variant_url = urllib.parse.urljoin(target_url, line_s)
                                extra = f"&slug={req_slug}&ep={req_ep}" if req_slug else ""
                                proxied_variant = f"{base_url}/stream.m3u8?url={urllib.parse.quote(variant_url, safe='')}{extra}"
                                lines.append(proxied_variant)
                            else:
                                lines.append(line)
                        master_bytes = '\n'.join(lines).encode('utf-8')
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
                        self.send_header('Access-Control-Allow-Origin', '*')
                        self.send_header('Access-Control-Allow-Headers', 'Range, Content-Type')
                        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
                        self.send_header('Content-Length', str(len(master_bytes)))
                        self.end_headers()
                        if not head_only:
                            self.safe_write(master_bytes)
                        return

                    # Media Playlist
                    lines = []
                    extracted_segs = []
                    extracted_durations = {}
                    cur_dur = 6.0

                    for line in raw_playlist.splitlines():
                        line_s = line.strip()
                        if not line_s:
                            continue

                        # Intercept AES-128 Encryption Key directive
                        if line_s.startswith('#EXT-X-KEY'):
                            m_k = re.search(r'URI=[\'"]([^\'"]+)[\'"]', line_s)
                            if m_k:
                                raw_key_uri = m_k.group(1)
                                full_key_url = urllib.parse.urljoin(target_url, raw_key_uri)
                                proxied_key_url = f"{{BASE_URL}}/stream?url={urllib.parse.quote(full_key_url, safe='')}"
                                line_mod = line_s.replace(f'URI="{raw_key_uri}"', f'URI="{proxied_key_url}"').replace(f"URI=\'{raw_key_uri}\'", f'URI="{proxied_key_url}"')
                                lines.append(line_mod)
                            else:
                                lines.append(line)
                        elif line_s.startswith('#EXT-X-MAP'):
                            m_map = re.search(r'URI=[\'"]([^\'"]+)[\'"]', line_s)
                            if m_map:
                                raw_map_uri = m_map.group(1)
                                full_map_url = urllib.parse.urljoin(target_url, raw_map_uri)
                                proxied_map_url = f"{{BASE_URL}}/stream?url={urllib.parse.quote(full_map_url, safe='')}"
                                line_mod = line_s.replace(f'URI="{raw_map_uri}"', f'URI="{proxied_map_url}"').replace(f"URI=\'{raw_map_uri}\'", f'URI="{proxied_map_url}"')
                                lines.append(line_mod)
                            else:
                                lines.append(line)
                        elif line_s.startswith('#EXTINF:'):
                            try:
                                dur_str = line_s.split(':')[1].split(',')[0].strip()
                                cur_dur = float(dur_str)
                            except Exception:
                                cur_dur = 6.0
                            lines.append(line)
                        elif line_s and not line_s.startswith('#'):
                            seg_url = urllib.parse.urljoin(target_url, line_s)
                            extracted_segs.append(seg_url)
                            extracted_durations[seg_url] = cur_dur
                            # DYNAMIC SCHEME & UNIFIED /stream or /proxy ENDPOINT
                            proxied_seg = f"{{BASE_URL}}/stream?url={urllib.parse.quote(seg_url, safe='')}"
                            lines.append(proxied_seg)
                            cur_dur = 6.0
                        else:
                            lines.append(line)

                    playlist_template = '\n'.join(lines)
                    mod_playlist = playlist_template.replace("{BASE_URL}", base_url).encode('utf-8')

                    is_aux_track = bool(re.search(r'(?:audio|sub|subtitle|caption|vtt|webvtt|lang[_=-])', target_url, re.I)) or any(
                        s.lower().endswith(('.vtt', '.aac', '.m4a', '.mp3', '.ac3', '.ec3')) for s in extracted_segs[:3]
                    )

                    if not is_aux_track:
                        with CACHE_LOCK:
                            ACTIVE_PLAYLIST_ID = canonical_id
                            CURRENT_SEGMENTS = extracted_segs
                            SEGMENT_DURATIONS = extracted_durations
                            CURRENT_PLAY_INDEX = 0
                            MODIFIED_PLAYLIST_TEMPLATE = playlist_template
                            MODIFIED_PLAYLIST_BYTES = mod_playlist

                        # Non-blocking pre-buffer of seg0 in RAM thread
                        with CACHE_LOCK:
                            has_seg0 = extracted_segs[0] in RAM_CACHE if extracted_segs else False
                        if not has_seg0 and extracted_segs:
                            threading.Thread(target=download_one_segment, args=(extracted_segs[0],), daemon=True).start()

                        WAKE_EVENT.set()

                    self.send_response(200)
                    self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
                    self.send_header('Content-Length', str(len(mod_playlist)))
                    self.end_headers()
                    if not head_only:
                        self.safe_write(mod_playlist)
                else:
                    # Discriminador binario de segmentos y páginas HTML
                    data = resp.read()
                    is_explicit_media = any(k in target_url.lower() for k in ('/hls/', '/video/', '/audio/', '.ts', '.mp4', '.m4s', '.key', '.vtt'))
                    is_real_html = not is_explicit_media and ('html' in content_type.lower() or target_url.endswith('.html')) and any(k in data[:512].lower() for k in (b'<html', b'<!doctype', b'<head', b'<script', b'iframe'))

                    if is_real_html:
                        html_data = data.decode('utf-8', errors='ignore')
                        extracted = extract_stream_from_html(html_data)
                        if not extracted and req_slug and req_ep:
                            extracted = resolve_fresh_stream(req_slug, int(req_ep))
                        if extracted:
                            self.send_response(302)
                            self.send_header('Location', f"{base_url}/stream.m3u8?url={urllib.parse.quote(extracted, safe='')}&slug={req_slug}&ep={req_ep}")
                            self.send_header('Access-Control-Allow-Origin', '*')
                            self.end_headers()
                            return
                        else:
                            self.send_response(404)
                            self.end_headers()
                            return

                    # Video / Audio Chunk (.ts / .mp4 / obfuscated .html) - cache in RAM and stream to client
                    with CACHE_LOCK:
                        if target_url not in RAM_CACHE and len(data) < 30 * 1024 * 1024:
                            RAM_CACHE[target_url] = data
                            TOTAL_CACHE_BYTES += len(data)

                    self.send_response(resp.status)
                    for h in ['Accept-Ranges', 'Content-Range']:
                        val = resp.headers.get(h)
                        if val: self.send_header(h, val)

                    # Content-Type hardening: si el CDN envió text/html para un chunk binario, forzar video/mp2t
                    out_ct = resp.headers.get('Content-Type', 'video/mp2t')
                    if is_explicit_media or (len(data) > 0 and data[0] == 0x47):
                        if 'html' in out_ct.lower() or 'text' in out_ct.lower():
                            out_ct = 'video/mp2t'
                    self.send_header('Content-Type', out_ct)
                    self.send_header('Content-Length', str(len(data)))
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.send_header('X-Buffer-Source', 'STREAM-LIVE')
                    self.end_headers()

                    if not head_only:
                        self.safe_write(data)
        except Exception as e:
            import traceback
            traceback.print_exc()
            print(f"[STREAM-FATAL] Exception in do_GET: {type(e)} {e}")
            try:
                self._fail_safe_redirect(target_url)
            except Exception:
                pass

    def log_message(self, format, *args):
        ts = time.strftime('%Y-%m-%d %H:%M:%S')
        r_hdr = getattr(self, 'headers', None)
        rng = r_hdr.get('Range', '') if r_hdr else ''
        t_seek = r_hdr.get('TimeSeekRange.dlna.org', '') if r_hdr else ''
        extra = f" | Range: {rng}" if rng else ""
        if t_seek: extra += f" | TimeSeek: {t_seek}"
        line = f"[{ts}] {self.address_string()} - {format % args}{extra}\n"
        try:
            with open('/tmp/soberano_requests.log', 'a') as f:
                f.write(line)
        except:
            pass

if __name__ == '__main__':
    print("[INIT] Initializing SQLite M3 Catalog Engine (WAL + 256MB mmap + FTS5)...")
    init_catalog_db()
    threading.Thread(target=catalog_background_sync_worker, daemon=True).start()

    print("[INIT] Building canonical anime token index for zero-decay JIT resolution...")
    build_token_index()
    print(f"[INIT] Indexed {len(TOKEN_TO_EPISODE)} canonical episode tokens.")

    if sys.platform == 'darwin':
        try:
            import subprocess
            subprocess.Popen(['caffeinate', '-i', '-s', '-w', str(os.getpid())])
            print("[POWER] Caffeinate assertion active: immune to macOS App Nap & idle sleep.")
        except Exception as e:
            print(f"[POWER] Note: caffeinate spawn skipped: {e}")

    try:
        soberano_dlna.start_dlna(PORT)
        print(f"[DLNA] Media Server broadcast active on UDP 1900 (multicast + subnet broadcast)")
    except Exception as e:
        print(f"[DLNA] Warning starting SSDP: {e}")

    ThreadedHTTPServer.allow_reuse_address = True
    server = ThreadedHTTPServer(('0.0.0.0', PORT), StreamProxyHandler)
    print(f"[HTTP] Zero-Decay Proxy listening on 0.0.0.0:{PORT}")
    server.serve_forever()