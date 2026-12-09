#!/usr/bin/env python3
"""
Soberano DLNA / UPnP Virtual Media Server Module (Refined for LG webOS)
Compliant with DLNA v1.50 / UPnP AV ContentDirectory 1.0 specifications.
Supports BrowseMetadata, BrowseDirectChildren, Search, and dual MP4/TS/HLS profiles.
"""
import os
import re
import json
import time
import socket
import struct
import threading
import urllib.parse
import xml.sax.saxutils

UUID = "uuid:2b9e6c2e-4b17-4e6f-9988-soberano-m3-anime"
SERVER_NAME = "Darwin/24.0 UPnP/1.0 DLNADOC/1.50 Soberano/1.0"
FRIENDLY_NAME = "Soberano Anime (Mac M3)"
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HTML_PATH = os.environ.get("SOBERANO_HTML_PATH", os.path.join(PROJECT_ROOT, "web", "mushoku_tensei.html"))
LOG_PATH = os.environ.get("SOBERANO_DLNA_LOG", "/tmp/soberano_dlna.log")

def log(msg):
    ts = time.strftime('%Y-%m-%d %H:%M:%S')
    line = f"[{ts}] {msg}\n"
    print(line, end="")
    try:
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(line)
    except:
        pass

def get_lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip

def load_anime_library():
    if not os.path.exists(HTML_PATH):
        return []
    try:
        with open(HTML_PATH, 'r', encoding='utf-8') as f:
            content = f.read()
        m = re.search(r'const\s+DEFAULT_LIBRARY\s*=\s*(\[\s*\{.*?\n\s*\]);', content, re.DOTALL)
        if m:
            return json.loads(m.group(1))
    except Exception as e:
        log(f"Error loading library: {e}")
    return []

def get_device_desc_xml(host):
    return f"""<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>
    <friendlyName>{FRIENDLY_NAME}</friendlyName>
    <manufacturer>Soberano</manufacturer>
    <manufacturerURL>http://{host}</manufacturerURL>
    <modelDescription>Zero-Disk Virtual RAM Anime Media Server</modelDescription>
    <modelName>Soberano DLNA</modelName>
    <modelNumber>1.0</modelNumber>
    <modelURL>http://{host}</modelURL>
    <serialNumber>M3-2026</serialNumber>
    <UDN>{UUID}</UDN>
    <dlna:X_DLNADOC>DMS-1.50</dlna:X_DLNADOC>
    <dlna:X_DLNACAP/>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>
        <SCPDURL>/upnp/cds_scpd.xml</SCPDURL>
        <controlURL>/upnp/control/cds</controlURL>
        <eventSubURL>/upnp/event/cds</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <SCPDURL>/upnp/cms_scpd.xml</SCPDURL>
        <controlURL>/upnp/control/cms</controlURL>
        <eventSubURL>/upnp/event/cms</eventSubURL>
      </service>
    </serviceList>
  </device>
</root>"""

def get_cds_scpd_xml():
    return """<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action>
      <name>GetSearchCapabilities</name>
      <argumentList><argument><name>SearchCaps</name><direction>out</direction><relatedStateVariable>SearchCapabilities</relatedStateVariable></argument></argumentList>
    </action>
    <action>
      <name>GetSortCapabilities</name>
      <argumentList><argument><name>SortCaps</name><direction>out</direction><relatedStateVariable>SortCapabilities</relatedStateVariable></argument></argumentList>
    </action>
    <action>
      <name>GetSystemUpdateID</name>
      <argumentList><argument><name>Id</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument></argumentList>
    </action>
    <action>
      <name>Browse</name>
      <argumentList>
        <argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument>
        <argument><name>BrowseFlag</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_BrowseFlag</relatedStateVariable></argument>
        <argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument>
        <argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument>
        <argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument>
        <argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument>
        <argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument>
      </argumentList>
    </action>
    <action>
      <name>Search</name>
      <argumentList>
        <argument><name>ContainerID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument>
        <argument><name>SearchCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SearchCriteria</relatedStateVariable></argument>
        <argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument>
        <argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument>
        <argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument>
        <argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument>
        <argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument>
      </argumentList>
    </action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ObjectID</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_BrowseFlag</name><dataType>string</dataType><allowedValueList><allowedValue>BrowseMetadata</allowedValue><allowedValue>BrowseDirectChildren</allowedValue></allowedValueList></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Filter</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_SortCriteria</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Index</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Count</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_UpdateID</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_SearchCriteria</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>SearchCapabilities</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>SortCapabilities</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>SystemUpdateID</name><dataType>ui4</dataType></stateVariable>
  </serviceStateTable>
</scpd>"""

def get_cms_scpd_xml():
    return """<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action>
      <name>GetProtocolInfo</name>
      <argumentList>
        <argument><name>Source</name><direction>out</direction><relatedStateVariable>SourceProtocolInfo</relatedStateVariable></argument>
        <argument><name>Sink</name><direction>out</direction><relatedStateVariable>SinkProtocolInfo</relatedStateVariable></argument>
      </argumentList>
    </action>
    <action>
      <name>GetCurrentConnectionIDs</name>
      <argumentList>
        <argument><name>ConnectionIDs</name><direction>out</direction><relatedStateVariable>CurrentConnectionIDs</relatedStateVariable></argument>
      </argumentList>
    </action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="yes"><name>SourceProtocolInfo</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>SinkProtocolInfo</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="yes"><name>CurrentConnectionIDs</name><dataType>string</dataType></stateVariable>
  </serviceStateTable>
</scpd>"""

def render_episode_item(ep, a_idx, s_idx, ep_idx, parent_id, anime_poster, host):
    ep_id = f"ep_{a_idx}_{s_idx}_{ep_idx}"
    ep_num = ep.get("episode", ep_idx + 1)
    ep_title = ep.get("title", f"Episodio {ep_num}")
    full_title = xml.sax.saxutils.escape(f"E{ep_num}: {ep_title}")
    poster = ep.get("poster") or anime_poster or ""
    art_tag = f"<upnp:albumArtURI>{xml.sax.saxutils.escape(poster)}</upnp:albumArtURI>" if poster else ""

    servers = ep.get("servers", [])
    stream_url = ""
    for srv in servers:
        u = srv.get("url", "")
        if "Pre-búfer RAM" in srv.get("name", "") or "jkplayer" in u or ".m3u8" in u:
            stream_url = u
            break
    if not stream_url and servers:
        stream_url = servers[0].get("url", "")
        
    enc_url = urllib.parse.quote(stream_url, safe='')

    # Calculate duration and virtual size for accurate seeking on webOS
    dur_sec = ep.get("duration_sec", 1440)
    hrs = dur_sec // 3600
    mins = (dur_sec % 3600) // 60
    secs = dur_sec % 60
    dur_str = f"{hrs:02d}:{mins:02d}:{secs:02d}.000"
    # Virtual size aligned to 188-byte MPEG-TS packets (~2.4 Mbps bitrate)
    est_size = (int(dur_sec * 300000) // 188) * 188

    # DLNA-compliant resources for LG webOS (Consensus: 188-byte MPEG-TS with DLNA.ORG_OP=11: Time & Byte Seeking)
    res_ts = (
        f'<res protocolInfo="http-get:*:video/mp2t:DLNA.ORG_PN=AVC_TS_HP_HD_AAC;DLNA.ORG_OP=11;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000" '
        f'size="{est_size}" duration="{dur_str}" bitrate="300000">'
        f'http://{host}/dlna/play_{a_idx}_{s_idx}_{ep_idx}.ts?url={enc_url}</res>'
    )
    res_ts2 = (
        f'<res protocolInfo="http-get:*:video/mp2t:DLNA.ORG_PN=MPEG_TS_HD_NA_ISO;DLNA.ORG_OP=11;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000" '
        f'size="{est_size}" duration="{dur_str}" bitrate="300000">'
        f'http://{host}/dlna/play_{a_idx}_{s_idx}_{ep_idx}.ts?url={enc_url}</res>'
    )
    res_hls = (
        f'<res protocolInfo="http-get:*:application/vnd.apple.mpegurl:DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000" '
        f'duration="{dur_str}">'
        f'http://{host}/stream.m3u8?url={enc_url}</res>'
    )

    return f"""<item id="{ep_id}" parentID="{parent_id}" restricted="1">
  <dc:title>{full_title}</dc:title>
  <upnp:class>object.item.videoItem.movie</upnp:class>
  <dc:creator>Soberano</dc:creator>
  <upnp:genre>Anime</upnp:genre>
  {art_tag}
  {res_ts}
  {res_ts2}
  {res_hls}
</item>"""

def build_didl_response(object_id, flag, host):
    """Build DIDL-Lite XML honoring BrowseMetadata vs BrowseDirectChildren."""
    library = load_anime_library()
    items = []

    # Case 1: BrowseMetadata (Metadata of the requested container itself)
    if flag == "BrowseMetadata":
        if object_id in ("0", "-1"):
            items.append(f"""<container id="0" parentID="-1" restricted="1" searchable="1" childCount="{len(library) + 1}">
  <dc:title>{FRIENDLY_NAME}</dc:title>
  <upnp:class>object.container</upnp:class>
</container>""")
        elif object_id == "all_episodes":
            items.append("""<container id="all_episodes" parentID="0" restricted="1" searchable="1">
  <dc:title>🎬 Todos los Episodios Recientes</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
</container>""")
        elif object_id.startswith("anime_"):
            parts = object_id.split("_")
            a_idx = int(parts[1])
            if a_idx < len(library):
                anime = library[a_idx]
                title = xml.sax.saxutils.escape(anime.get("title", f"Anime {a_idx}"))
                seasons_count = len(anime.get("seasons", []))
                poster = anime.get("poster", "")
                art = f"<upnp:albumArtURI>{xml.sax.saxutils.escape(poster)}</upnp:albumArtURI>" if poster else ""
                items.append(f"""<container id="{object_id}" parentID="0" restricted="1" searchable="1" childCount="{seasons_count}">
  <dc:title>{title}</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
  {art}
</container>""")
        elif object_id.startswith("season_"):
            parts = object_id.split("_")
            a_idx = int(parts[1])
            s_idx = int(parts[2])
            if a_idx < len(library):
                anime = library[a_idx]
                seasons = anime.get("seasons", [])
                if s_idx < len(seasons):
                    season = seasons[s_idx]
                    s_name = xml.sax.saxutils.escape(season.get("name", f"Temporada {s_idx+1}"))
                    ep_count = len(season.get("episodes", []))
                    items.append(f"""<container id="{object_id}" parentID="anime_{a_idx}" restricted="1" searchable="1" childCount="{ep_count}">
  <dc:title>{s_name}</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
</container>""")

    # Case 2: BrowseDirectChildren (The contents inside the container)
    else:
        if object_id in ("0", "-1"):
            # Root: Show Anime series folders + quick "Todos los Episodios" folder
            for idx, anime in enumerate(library):
                cid = f"anime_{idx}"
                title = xml.sax.saxutils.escape(anime.get("title", f"Anime {idx}"))
                poster = anime.get("poster", "")
                art_tag = f"<upnp:albumArtURI>{xml.sax.saxutils.escape(poster)}</upnp:albumArtURI>" if poster else ""
                seasons_count = len(anime.get("seasons", []))
                items.append(f"""<container id="{cid}" parentID="0" restricted="1" searchable="1" childCount="{seasons_count}">
  <dc:title>{title}</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
  {art_tag}
</container>""")
            # Quick direct access folder
            items.append("""<container id="all_episodes" parentID="0" restricted="1" searchable="1">
  <dc:title>🎬 Todos los Episodios Recientes</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
</container>""")

        elif object_id == "all_episodes":
            # Flat list of all episodes from all series
            for a_idx, anime in enumerate(library):
                poster = anime.get("poster", "")
                for s_idx, season in enumerate(anime.get("seasons", [])):
                    for ep_idx, ep in enumerate(season.get("episodes", [])):
                        items.append(render_episode_item(ep, a_idx, s_idx, ep_idx, "all_episodes", poster, host))

        elif object_id.startswith("anime_"):
            parts = object_id.split("_")
            a_idx = int(parts[1])
            if a_idx < len(library):
                anime = library[a_idx]
                seasons = anime.get("seasons", [])
                poster = anime.get("poster", "")
                art_tag = f"<upnp:albumArtURI>{xml.sax.saxutils.escape(poster)}</upnp:albumArtURI>" if poster else ""
                
                # If only 1 season, directly list episodes so user doesn't have an extra folder click
                if len(seasons) == 1:
                    season = seasons[0]
                    for ep_idx, ep in enumerate(season.get("episodes", [])):
                        items.append(render_episode_item(ep, a_idx, 0, ep_idx, object_id, poster, host))
                else:
                    for s_idx, season in enumerate(seasons):
                        cid = f"season_{a_idx}_{s_idx}"
                        s_name = xml.sax.saxutils.escape(season.get("name", f"Temporada {s_idx+1}"))
                        ep_count = len(season.get("episodes", []))
                        items.append(f"""<container id="{cid}" parentID="{object_id}" restricted="1" searchable="1" childCount="{ep_count}">
  <dc:title>{s_name}</dc:title>
  <upnp:class>object.container.storageFolder</upnp:class>
  {art_tag}
</container>""")

        elif object_id.startswith("season_"):
            parts = object_id.split("_")
            a_idx = int(parts[1])
            s_idx = int(parts[2])
            if a_idx < len(library):
                anime = library[a_idx]
                seasons = anime.get("seasons", [])
                if s_idx < len(seasons):
                    season = seasons[s_idx]
                    poster = anime.get("poster", "")
                    for ep_idx, ep in enumerate(season.get("episodes", [])):
                        items.append(render_episode_item(ep, a_idx, s_idx, ep_idx, object_id, poster, host))

    didl_inner = "".join(items)
    didl = f'<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">{didl_inner}</DIDL-Lite>'
    return didl, len(items)

def handle_cds_soap(body_str, host):
    """Handle ContentDirectory SOAP calls (Browse & Search)."""
    m_obj = re.search(r'<(?:ObjectID|ContainerID)[^>]*>([^<]+)</(?:ObjectID|ContainerID)>', body_str)
    object_id = m_obj.group(1).strip() if m_obj else "0"

    m_flag = re.search(r'<BrowseFlag[^>]*>([^<]+)</BrowseFlag>', body_str)
    flag = m_flag.group(1).strip() if m_flag else "BrowseDirectChildren"

    is_search = ("<u:Search" in body_str or "SearchCriteria" in body_str)
    tag_name = "SearchResponse" if is_search else "BrowseResponse"

    log(f"[DLNA SOAP] ObjectID={object_id} Flag={flag} IsSearch={is_search}")

    didl_xml, count = build_didl_response(object_id, flag, host)
    escaped_didl = xml.sax.saxutils.escape(didl_xml)

    soap_resp = f"""<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:{tag_name} xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">
      <Result>{escaped_didl}</Result>
      <NumberReturned>{count}</NumberReturned>
      <TotalMatches>{count}</TotalMatches>
      <UpdateID>1</UpdateID>
    </u:{tag_name}>
  </s:Body>
</s:Envelope>"""
    return soap_resp

def handle_cms_soap(body_str):
    proto_info = "http-get:*:video/mp4:*,http-get:*:video/mp2t:*,http-get:*:application/vnd.apple.mpegurl:*,http-get:*:video/vnd.dlna.mpeg-tts:*"
    return f"""<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:GetProtocolInfoResponse xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1">
      <Source>{proto_info}</Source>
      <Sink></Sink>
    </u:GetProtocolInfoResponse>
  </s:Body>
</s:Envelope>"""

class SSDPAnnouncer(threading.Thread):
    def __init__(self, port):
        super().__init__(daemon=True)
        self.port = port
        self.lan_ip = get_lan_ip()
        self.running = True

    def run(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        
        try:
            sock.bind(('', 1900))
            mreq = struct.pack('4sl', socket.inet_aton('239.255.255.250'), socket.INADDR_ANY)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        except Exception as e:
            log(f"[SSDP] Failed to bind 1900: {e}")
            return

        sock.settimeout(1.0)
        last_notify = 0
        last_ip_check = 0
        # Initial burst on startup
        for _ in range(3):
            self.send_notify_alive()
            time.sleep(0.15)

        while self.running:
            now = time.time()
            
            # Periodic IP change detection (every 10 seconds)
            if now - last_ip_check > 10:
                last_ip_check = now
                current_ip = get_lan_ip()
                if current_ip != self.lan_ip and current_ip != '127.0.0.1':
                    log(f"[SSDP] LAN IP Shift Detected: {self.lan_ip} -> {current_ip}. Broadcasting byebye + alive...")
                    self.send_notify_byebye(self.lan_ip)
                    self.lan_ip = current_ip
                    self.send_notify_alive()
                    last_notify = now

            # Heartbeat announcement every 180 seconds (ensures 1800s cache-control never expires)
            if now - last_notify > 180:
                self.send_notify_alive()
                last_notify = now

            try:
                data, addr = sock.recvfrom(2048)
                msg = data.decode('utf-8', errors='ignore')
                if 'M-SEARCH' in msg and ('ssdp:discover' in msg or 'MAN:' in msg):
                    self.handle_msearch(msg, addr)
            except socket.timeout:
                continue
            except Exception:
                pass

        sock.close()

    def send_notify_alive(self):
        self.lan_ip = get_lan_ip()
        location = f"http://{self.lan_ip}:{self.port}/upnp/desc.xml"
        targets = [
            "upnp:rootdevice",
            UUID,
            "urn:schemas-upnp-org:device:MediaServer:1",
            "urn:schemas-upnp-org:service:ContentDirectory:1",
            "urn:schemas-upnp-org:service:ConnectionManager:1"
        ]

        sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        sender.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        
        for nt in targets:
            usn = f"{UUID}::{nt}" if nt != UUID else UUID
            packet = (
                "NOTIFY * HTTP/1.1\r\n"
                "HOST: 239.255.255.250:1900\r\n"
                "CACHE-CONTROL: max-age=1800\r\n"
                f"LOCATION: {location}\r\n"
                f"NT: {nt}\r\n"
                "NTS: ssdp:alive\r\n"
                f"SERVER: {SERVER_NAME}\r\n"
                f"USN: {usn}\r\n\r\n"
            ).encode('utf-8')
            try:
                # Dual transmission: multicast and subnet broadcast
                sender.sendto(packet, ('239.255.255.250', 1900))
                sender.sendto(packet, ('255.255.255.255', 1900))
            except Exception:
                pass
        sender.close()

    def send_notify_byebye(self, old_ip):
        location = f"http://{old_ip}:{self.port}/upnp/desc.xml"
        targets = [
            "upnp:rootdevice",
            UUID,
            "urn:schemas-upnp-org:device:MediaServer:1",
            "urn:schemas-upnp-org:service:ContentDirectory:1",
            "urn:schemas-upnp-org:service:ConnectionManager:1"
        ]

        sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        sender.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        
        for nt in targets:
            usn = f"{UUID}::{nt}" if nt != UUID else UUID
            packet = (
                "NOTIFY * HTTP/1.1\r\n"
                "HOST: 239.255.255.250:1900\r\n"
                f"LOCATION: {location}\r\n"
                f"NT: {nt}\r\n"
                "NTS: ssdp:byebye\r\n"
                f"SERVER: {SERVER_NAME}\r\n"
                f"USN: {usn}\r\n\r\n"
            ).encode('utf-8')
            try:
                sender.sendto(packet, ('239.255.255.250', 1900))
                sender.sendto(packet, ('255.255.255.255', 1900))
            except Exception:
                pass
        sender.close()

    def handle_msearch(self, msg, addr):
        m_st = re.search(r'ST:\s*([^\r\n]+)', msg, re.IGNORECASE)
        st = m_st.group(1).strip() if m_st else "ssdp:all"
        self.lan_ip = get_lan_ip()
        location = f"http://{self.lan_ip}:{self.port}/upnp/desc.xml"

        targets = []
        if st in ("ssdp:all", "upnp:rootdevice"):
            targets.append("upnp:rootdevice")
            targets.append("urn:schemas-upnp-org:device:MediaServer:1")
        elif st == "urn:schemas-upnp-org:device:MediaServer:1":
            targets.append("urn:schemas-upnp-org:device:MediaServer:1")
        elif st == UUID:
            targets.append(UUID)
        elif "ContentDirectory" in st:
            targets.append("urn:schemas-upnp-org:service:ContentDirectory:1")
        elif "ConnectionManager" in st:
            targets.append("urn:schemas-upnp-org:service:ConnectionManager:1")
        else:
            targets.append("upnp:rootdevice")

        sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        for t in targets:
            usn = f"{UUID}::{t}" if t != UUID else UUID
            resp = (
                "HTTP/1.1 200 OK\r\n"
                "CACHE-CONTROL: max-age=1800\r\n"
                "EXT:\r\n"
                f"LOCATION: {location}\r\n"
                f"SERVER: {SERVER_NAME}\r\n"
                f"ST: {t}\r\n"
                f"USN: {usn}\r\n"
                "Content-Length: 0\r\n\r\n"
            ).encode('utf-8')
            try:
                sender.sendto(resp, addr)
            except Exception:
                pass
        sender.close()

def start_dlna(port):
    announcer = SSDPAnnouncer(port)
    announcer.start()
    return announcer

