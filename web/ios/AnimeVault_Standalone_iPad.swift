//
//  AnimeVault_Standalone_iPad.swift
//  Soberano Hub 3.0 — 100% Independiente y Nativo en iOS / iPadOS (CERO Servidor Mac)
//  Orquestado por Hermano Mayor + Consenso
//  • Funciona con tu Mac 100% APAGADA, en 5G/4G o cualquier Wi-Fi del mundo.
//  • Incluye: Anime HD (JKanime directo) + Películas 4K/HD (TMDB/VixSrc directo) + Series TV (TMDB/VixSrc directo)
//  • Reproductor Nativo AVPlayer (.m3u8 directo con PiP y AirPlay) + WKWebView Ad-Shield (0 Popups)
//

import SwiftUI
import AVKit
import WebKit

// MARK: - 1. MODELOS DE DATOS UNIFICADOS (ANIME + PELÍCULAS + SERIES)
enum MediaCategory: String, CaseIterable, Identifiable, Codable {
    case anime = "Anime"
    case movies = "Películas"
    case series = "Series TV"
    
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .anime: return "sparkles.tv.fill"
        case .movies: return "film.fill"
        case .series: return "tv.inset.filled"
        }
    }
}

struct MediaCardItem: Identifiable, Hashable, Codable {
    var id: String { "\(category.rawValue)-\(slugOrId)" }
    let slugOrId: String
    let title: String
    let poster: String
    let badge: String?
    let category: MediaCategory
    let overview: String?
}

struct WatchHistoryItem: Identifiable, Codable, Hashable {
    var id: String { "\(category.rawValue)-\(slugOrId)" }
    let slugOrId: String
    let title: String
    let poster: String
    let category: MediaCategory
    var season: Int
    var episode: Int
    var updatedAt: Date
}

struct GenreChip: Identifiable, Hashable {
    var id: String { code }
    let name: String
    let code: String
    let tmdbMovieGenreId: String
    let tmdbSeriesGenreId: String
    let icon: String
}

struct MediaFullDetail: Identifiable {
    var id: String { "\(category.rawValue)-\(slugOrId)" }
    let slugOrId: String
    let title: String
    let synopsis: String
    let totalSeasons: Int
    let totalEpisodes: Int
    let poster: String
    let category: MediaCategory
}

struct StreamServerOption: Identifiable, Hashable {
    var id: String { "\(name)-\(url)" }
    let name: String
    let url: String
    let referer: String
    let isDirectHLS: Bool
}

// MARK: - 2. MOTOR 100% AUTÓNOMO EN SILICIO iOS (CERO DEPENDENCIA DEL MAC)
@MainActor
class AutonomousStreamingEngine {
    static let shared = AutonomousStreamingEngine()
    
    private let userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"

    static let genres: [GenreChip] = [
        GenreChip(name: "Populares", code: "all", tmdbMovieGenreId: "", tmdbSeriesGenreId: "", icon: "flame.fill"),
        GenreChip(name: "Isekai / Fantasía", code: "isekai", tmdbMovieGenreId: "14", tmdbSeriesGenreId: "10765", icon: "wand.and.stars"),
        GenreChip(name: "Shounen / Acción", code: "shounen", tmdbMovieGenreId: "28", tmdbSeriesGenreId: "10759", icon: "bolt.fill"),
        GenreChip(name: "Seinen / Thriller", code: "seinen", tmdbMovieGenreId: "53", tmdbSeriesGenreId: "80", icon: "bolt.shield.fill"),
        GenreChip(name: "Aventura", code: "aventura", tmdbMovieGenreId: "12", tmdbSeriesGenreId: "10759", icon: "safari.fill"),
        GenreChip(name: "Sci-Fi", code: "sci-fi", tmdbMovieGenreId: "878", tmdbSeriesGenreId: "10765", icon: "cpu.fill"),
        GenreChip(name: "Comedia", code: "comedia", tmdbMovieGenreId: "35", tmdbSeriesGenreId: "35", icon: "face.smiling.fill"),
        GenreChip(name: "Romance", code: "romance", tmdbMovieGenreId: "10749", tmdbSeriesGenreId: "18", icon: "heart.fill"),
        GenreChip(name: "Sobrenatural / Terror", code: "sobrenatural", tmdbMovieGenreId: "27", tmdbSeriesGenreId: "9648", icon: "moon.stars.fill")
    ]

    private func fetchRaw(urlStr: String, referer: String = "https://jkanime.net/", timeout: TimeInterval = 8.0) async -> Data? {
        guard let url = URL(string: urlStr) else { return nil }
        var req = URLRequest(url: url)
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        req.setValue(referer, forHTTPHeaderField: "Referer")
        req.timeoutInterval = timeout
        do {
            let (data, _) = try await URLSession.shared.data(for: req)
            return data
        } catch {
            return nil
        }
    }

    private func fetchHTML(urlStr: String, referer: String = "https://jkanime.net/", timeout: TimeInterval = 8.0) async -> String? {
        guard let data = await fetchRaw(urlStr: urlStr, referer: referer, timeout: timeout) else { return nil }
        return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1)
    }

    func fetchCatalog(category: MediaCategory, genre: GenreChip) async -> [MediaCardItem] {
        switch category {
        case .anime:
            if genre.code == "all" {
                let pop = await fetchAnimePopular()
                return pop.isEmpty ? await fetchAnimeRecent() : pop
            } else {
                guard let html = await fetchHTML(urlStr: "https://jkanime.net/directorio?genero=\(genre.code)") else { return [] }
                return parseAnimeDirectory(html: html)
            }
        case .movies:
            let path = genre.tmdbMovieGenreId.isEmpty
                ? "trending/movie/day?language=es-ES"
                : "discover/movie?with_genres=\(genre.tmdbMovieGenreId)&language=es-ES"
            return await fetchTMDBList(subpath: path, category: .movies)
        case .series:
            let path = genre.tmdbSeriesGenreId.isEmpty
                ? "trending/tv/day?language=es-ES"
                : "discover/tv?with_genres=\(genre.tmdbSeriesGenreId)&language=es-ES"
            return await fetchTMDBList(subpath: path, category: .series)
        }
    }

    func search(query: String, category: MediaCategory) async -> [MediaCardItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        switch category {
        case .anime:
            let clean = trimmed.replacingOccurrences(of: " ", with: "_")
            guard let encoded = clean.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
                  let html = await fetchHTML(urlStr: "https://jkanime.net/buscar/\(encoded)/") else { return [] }
            return parseAnimeDirectory(html: html)
        case .movies:
            guard let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return [] }
            return await fetchTMDBList(subpath: "search/movie?query=\(encoded)&language=es-ES", category: .movies)
        case .series:
            guard let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return [] }
            return await fetchTMDBList(subpath: "search/tv?query=\(encoded)&language=es-ES", category: .series)
        }
    }

    private func fetchTMDBList(subpath: String, category: MediaCategory) async -> [MediaCardItem] {
        let urlStr = "https://nabby.pro/api/tmdb/\(subpath)"
        guard let data = await fetchRaw(urlStr: urlStr, referer: "https://nabby.pro/"),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let results = json["results"] as? [[String: Any]] else { return [] }

        var items: [MediaCardItem] = []
        for r in results {
            guard let idNum = r["id"] as? Int,
                  let posterPath = r["poster_path"] as? String, !posterPath.isEmpty else { continue }
            let title = (r["title"] as? String) ?? (r["name"] as? String) ?? "Título HD"
            let overview = (r["overview"] as? String) ?? ""
            let vote = (r["vote_average"] as? Double) ?? 0.0
            let badge = vote > 0 ? String(format: "★ %.1f", vote) : "4K HD"
            items.append(MediaCardItem(
                slugOrId: String(idNum),
                title: title,
                poster: "https://image.tmdb.org/t/p/w500\(posterPath)",
                badge: badge,
                category: category,
                overview: overview
            ))
        }
        return items
    }

    private func fetchAnimePopular() async -> [MediaCardItem] {
        guard let html = await fetchHTML(urlStr: "https://jkanime.net/") else { return [] }
        var results: [MediaCardItem] = []
        let pattern = "<div class=\"card\">\\s*<a href=\"https://jkanime\\.net/([^/]+)/\"><div class=\"card-img\"><img class=\"card-img-top\" src=\"([^\"]+)\"[^>]*>.*?data-rank=\"(\\d+)\".*?<h5 class=\"card-title\">([^<]+)</h5>"
        if let regex = try? NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators]) {
            let ns = html as NSString
            let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                let slug = ns.substring(with: m.range(at: 1))
                let poster = ns.substring(with: m.range(at: 2))
                let rank = ns.substring(with: m.range(at: 3))
                let title = ns.substring(with: m.range(at: 4)).trimmingCharacters(in: .whitespacesAndNewlines)
                results.append(MediaCardItem(slugOrId: slug, title: title, poster: poster, badge: "#\(rank)", category: .anime, overview: nil))
            }
        }
        return results
    }

    private func fetchAnimeRecent() async -> [MediaCardItem] {
        guard let html = await fetchHTML(urlStr: "https://jkanime.net/") else { return [] }
        var results: [MediaCardItem] = []
        let pattern = "<a[^>]+href=[\"']https://jkanime\\.net/([a-zA-Z0-9\\-]+)/(\\d+)/?[\"'][^>]*>(.*?)</a>"
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators]) else { return [] }
        let ns = html as NSString
        let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
        for m in matches {
            let slug = ns.substring(with: m.range(at: 1))
            let ep = ns.substring(with: m.range(at: 2))
            var title = ns.substring(with: m.range(at: 3))
            title = title.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty && !slug.contains("directorio") && !results.contains(where: { $0.slugOrId == slug }) {
                results.append(MediaCardItem(
                    slugOrId: slug,
                    title: title,
                    poster: "https://cdn.jkdesa.com/assets/images/animes/image/\(slug).jpg",
                    badge: "Ep \(ep)",
                    category: .anime,
                    overview: nil
                ))
            }
        }
        return results
    }

    private func parseAnimeDirectory(html: String) -> [MediaCardItem] {
        var results: [MediaCardItem] = []
        let ns = html as NSString
        let pattern = "https://jkanime\\.net/([a-zA-Z0-9\\-_]+)/"
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
        let blacklist: Set<String> = ["directorio", "buscar", "horario", "top", "antuanime", "usuario", "terminos-y-condiciones", "assets", "cdn"]
        for m in matches {
            let slug = ns.substring(with: m.range(at: 1))
            if blacklist.contains(slug) || results.contains(where: { $0.slugOrId == slug }) { continue }
            let humanTitle = slug.replacingOccurrences(of: "-", with: " ").capitalized
            let poster = "https://cdn.jkdesa.com/assets/images/animes/image/\(slug).jpg"
            results.append(MediaCardItem(slugOrId: slug, title: humanTitle, poster: poster, badge: "Anime HD", category: .anime, overview: nil))
            if results.count >= 36 { break }
        }
        return results
    }

    func fetchDetail(item: MediaCardItem) async -> MediaFullDetail {
        switch item.category {
        case .movies:
            return MediaFullDetail(
                slugOrId: item.slugOrId,
                title: item.title,
                synopsis: item.overview?.isEmpty == false ? item.overview! : "Película en Alta Definición con audio y subtítulos en español.",
                totalSeasons: 1,
                totalEpisodes: 1,
                poster: item.poster,
                category: .movies
            )
        case .series:
            var seasonsCount = 1
            var epsCount = 12
            var synopsis = item.overview ?? ""
            if let data = await fetchRaw(urlStr: "https://nabby.pro/api/tmdb/tv/\(item.slugOrId)?language=es-ES", referer: "https://nabby.pro/"),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let ov = json["overview"] as? String, !ov.isEmpty { synopsis = ov }
                if let nSeasons = json["number_of_seasons"] as? Int, nSeasons > 0 { seasonsCount = nSeasons }
                if let seasonsArr = json["seasons"] as? [[String: Any]],
                   let firstS = seasonsArr.first(where: { ($0["season_number"] as? Int) == 1 }),
                   let epC = firstS["episode_count"] as? Int, epC > 0 {
                    epsCount = epC
                }
            }
            return MediaFullDetail(
                slugOrId: item.slugOrId,
                title: item.title,
                synopsis: synopsis.isEmpty ? "Serie de TV en Alta Definición." : synopsis,
                totalSeasons: seasonsCount,
                totalEpisodes: epsCount,
                poster: item.poster,
                category: .series
            )
        case .anime:
            let slug = item.slugOrId
            guard let html = await fetchHTML(urlStr: "https://jkanime.net/\(slug)/") else {
                return MediaFullDetail(slugOrId: slug, title: item.title, synopsis: "Anime HD", totalSeasons: 1, totalEpisodes: 12, poster: item.poster, category: .anime)
            }
            let ns = html as NSString
            var title = item.title
            if let regex = try? NSRegularExpression(pattern: "<h1>(.*?)</h1>"),
               let m = regex.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)) {
                title = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            var synopsis = ""
            if let regex = try? NSRegularExpression(pattern: "<meta name=\"description\" content=\"(.*?)\""),
               let m = regex.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)) {
                synopsis = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            var epsCount = 12
            if let uepRegex = try? NSRegularExpression(pattern: "id=\"uep\"[^>]*href=\"[^\"]*/(\\d+)/?\""),
               let m = uepRegex.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)),
               let count = Int(ns.substring(with: m.range(at: 1))) {
                epsCount = count
            } else if let regex = try? NSRegularExpression(pattern: "<span>Episodios:</span>\\s*(\\d+)"),
                      let m = regex.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)),
                      let count = Int(ns.substring(with: m.range(at: 1))), count > 0 {
                epsCount = count
            } else if let pageRegex = try? NSRegularExpression(pattern: "#pag(\\d+)\">\\d+\\s*-\\s*(\\d+)</a>") {
                let matches = pageRegex.matches(in: html, range: NSRange(location: 0, length: ns.length))
                let nums = matches.compactMap { Int(ns.substring(with: $0.range(at: 2))) }
                if let maxNum = nums.max() { epsCount = maxNum }
            }
            return MediaFullDetail(slugOrId: slug, title: title, synopsis: synopsis, totalSeasons: 1, totalEpisodes: max(1, epsCount), poster: item.poster, category: .anime)
        }
    }

    func resolveStreams(category: MediaCategory, slugOrId: String, season: Int, episode: Int) async -> [StreamServerOption] {
        switch category {
        case .movies, .series:
            return await resolveTMDBStreams(tmdbId: slugOrId, isSeries: category == .series, season: season, episode: episode)
        case .anime:
            return await resolveAnimeStreams(slug: slugOrId, episode: episode)
        }
    }

    private func resolveTMDBStreams(tmdbId: String, isSeries: Bool, season: Int, episode: Int) async -> [StreamServerOption] {
        var options: [StreamServerOption] = []
        let apiURL = isSeries
            ? "https://vixsrc.to/api/tv/\(tmdbId)/\(season)/\(episode)"
            : "https://vixsrc.to/api/movie/\(tmdbId)"
        let refURL = isSeries
            ? "https://vixsrc.to/tv/\(tmdbId)/\(season)/\(episode)"
            : "https://vixsrc.to/movie/\(tmdbId)"

        if let data = await fetchRaw(urlStr: apiURL, referer: refURL, timeout: 6.0),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let embedPath = (json["src"] as? String) ?? (json["embed"] as? String) {
            let fullEmbed = embedPath.hasPrefix("http") ? embedPath : "https://vixsrc.to\(embedPath)"
            if let html = await fetchHTML(urlStr: fullEmbed, referer: refURL, timeout: 6.0) {
                let ns = html as NSString
                let tokRegex = try? NSRegularExpression(pattern: "['\"]token['\"]\\s*:\\s*['\"]([^'\"]+)['\"]")
                let expRegex = try? NSRegularExpression(pattern: "['\"]expires['\"]\\s*:\\s*['\"]([^'\"]+)['\"]")
                let urlRegex = try? NSRegularExpression(pattern: "url\\s*:\\s*['\"](https?://[^'\"]+)['\"]")

                if let mTok = tokRegex?.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)),
                   let mExp = expRegex?.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)),
                   let mUrl = urlRegex?.firstMatch(in: html, range: NSRange(location: 0, length: ns.length)) {
                    let token = ns.substring(with: mTok.range(at: 1))
                    let expires = ns.substring(with: mExp.range(at: 1))
                    let basePlaylist = ns.substring(with: mUrl.range(at: 1))
                    let m3u8ES = "\(basePlaylist)?token=\(token)&expires=\(expires)&h=1&lang=es"
                    options.append(StreamServerOption(name: "⚡ Nativo AVPlayer (HLS Español)", url: m3u8ES, referer: "https://vixsrc.to/", isDirectHLS: true))
                }
            }
        }

        let vidlink = isSeries
            ? "https://vidlink.pro/tv/\(tmdbId)/\(season)/\(episode)?ds_lang=es&autoplay=true"
            : "https://vidlink.pro/movie/\(tmdbId)?ds_lang=es&autoplay=true"
        let videasy = isSeries
            ? "https://player.videasy.to/tv/\(tmdbId)/\(season)/\(episode)?color=3b82f6&overlay=true&ds_lang=es&autoplay=1"
            : "https://player.videasy.to/movie/\(tmdbId)?color=3b82f6&overlay=true&ds_lang=es&autoplay=1"
        let vixWeb = isSeries
            ? "https://vixsrc.to/tv/\(tmdbId)/\(season)/\(episode)"
            : "https://vixsrc.to/movie/\(tmdbId)"

        options.append(StreamServerOption(name: "🛡️ VidLink Pro (Sub ES)", url: vidlink, referer: "https://vidlink.pro/", isDirectHLS: false))
        options.append(StreamServerOption(name: "🛡️ Videasy 4K (Multi-Audio ES)", url: videasy, referer: "https://player.videasy.to/", isDirectHLS: false))
        options.append(StreamServerOption(name: "🛡️ VixSrc Direct", url: vixWeb, referer: "https://vixsrc.to/", isDirectHLS: false))
        return options
    }

    private func resolveAnimeStreams(slug: String, episode: Int) async -> [StreamServerOption] {
        var options: [StreamServerOption] = []
        let pageURL = "https://jkanime.net/\(slug)/\(episode)/"
        guard let html = await fetchHTML(urlStr: pageURL, referer: "https://jkanime.net/") else { return options }
        let ns = html as NSString

        let iframePattern = "video\\[(\\d+)\\]\\s*=\\s*['\"]<iframe[^>]*src=['\"]([^'\"]+)['\"]"
        if let regex = try? NSRegularExpression(pattern: iframePattern) {
            let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                let idx = ns.substring(with: m.range(at: 1))
                var embedURL = ns.substring(with: m.range(at: 2))
                if embedURL.hasPrefix("//") { embedURL = "https:" + embedURL }
                else if embedURL.hasPrefix("/") { embedURL = "https://jkanime.net" + embedURL }

                if let jkHTML = await fetchHTML(urlStr: embedURL, referer: pageURL, timeout: 5.0) {
                    let m3u8Pattern = "['\"](https?://[^'\"]+\\.(?:m3u8|mp4)[^'\"]*)['\"]"
                    if let mRegex = try? NSRegularExpression(pattern: m3u8Pattern),
                       let mMatch = mRegex.firstMatch(in: jkHTML, range: NSRange(location: 0, length: (jkHTML as NSString).length)) {
                        let directMedia = (jkHTML as NSString).substring(with: mMatch.range(at: 1))
                        options.insert(StreamServerOption(name: "⚡ Nativo AVPlayer #\(idx)", url: directMedia, referer: "https://jkanime.net/", isDirectHLS: true), at: 0)
                    }
                }
                options.append(StreamServerOption(name: "🛡️ JKPlayer #\(idx)", url: embedURL, referer: pageURL, isDirectHLS: false))
            }
        }

        let b64Pattern = "\"remote\"\\s*:\\s*\"([A-Za-z0-9+/=]+)\".*?\"server\"\\s*:\\s*\"([^\"]+)\""
        if let bRegex = try? NSRegularExpression(pattern: b64Pattern) {
            let matches = bRegex.matches(in: html, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                let b64 = ns.substring(with: m.range(at: 1))
                let srvName = ns.substring(with: m.range(at: 2))
                if let data = Data(base64Encoded: b64),
                   let decodedURL = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   decodedURL.hasPrefix("http") {
                    options.append(StreamServerOption(name: "🛡️ \(srvName)", url: decodedURL, referer: pageURL, isDirectHLS: false))
                }
            }
        }
        return options
    }
}

// MARK: - 3. REPRODUCTOR WEB BLINDADO ANTI-POPUPS (WKWEBVIEW NATIVO)
struct ShieldedWebPlayerView: UIViewRepresentable {
    let urlString: String
    let referer: String

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = true

        let adShieldJS = """
        window.open = function() { return null; };
        setInterval(() => {
            document.querySelectorAll('a[target="_blank"], div[style*="z-index: 2147483647"], iframe[src*="ads"], iframe[src*="pop"]').forEach(el => el.remove());
        }, 700);
        """
        let userScript = WKUserScript(source: adShieldJS, injectionTime: .atDocumentStart, forMainFrameOnly: false)
        config.userContentController.addUserScript(userScript)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.customUserAgent = "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard let url = URL(string: urlString) else { return }
        if webView.url?.absoluteString != urlString {
            var req = URLRequest(url: url)
            req.setValue(referer, forHTTPHeaderField: "Referer")
            webView.load(req)
        }
    }

    class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            return nil
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let host = navigationAction.request.url?.host?.lowercased() else {
                decisionHandler(.allow)
                return
            }
            let blockedAds = ["doubleclick", "adservice", "popads", "propellerads", "exoclick", "juicyads", "adsterra", "onclick", "bet365", "1xbet", "traffic", "syndication"]
            if blockedAds.contains(where: { host.contains($0) }) {
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}

// MARK: - 4. VIEWMODEL MAESTRO 100% INDEPENDIENTE
@MainActor
class SoberanoAutonomousViewModel: ObservableObject {
    @Published var selectedCategory: MediaCategory = .anime
    @Published var selectedGenre: GenreChip = AutonomousStreamingEngine.genres[0]
    @Published var items: [MediaCardItem] = []
    @Published var continueWatching: [WatchHistoryItem] = []
    @Published var searchQuery: String = ""
    @Published var isLoading: Bool = false
    @Published var selectedDetail: MediaFullDetail? = nil
    
    @Published var avPlayer: AVPlayer? = nil
    @Published var activeWebServer: StreamServerOption? = nil
    @Published var availableServers: [StreamServerOption] = []
    @Published var selectedServer: StreamServerOption? = nil
    @Published var isPlaying: Bool = false
    @Published var isResolvingStream: Bool = false
    @Published var nowPlayingTitle: String = ""
    @Published var currentSlugOrId: String = ""
    @Published var currentCategory: MediaCategory = .anime
    @Published var currentSeason: Int = 1
    @Published var currentEpisode: Int = 1

    private let historyKey = "soberano_autonomous_watch_history_v2"

    init() {
        loadContinueWatching()
        reloadCatalog()
    }

    func loadContinueWatching() {
        if let data = UserDefaults.standard.data(forKey: historyKey),
           let decoded = try? JSONDecoder().decode([WatchHistoryItem].self, from: data) {
            self.continueWatching = decoded.sorted(by: { $0.updatedAt > $1.updatedAt })
        }
    }

    func saveToContinueWatching(slugOrId: String, title: String, poster: String, category: MediaCategory, season: Int, episode: Int) {
        var list = continueWatching.filter { !($0.slugOrId == slugOrId && $0.category == category) }
        let entry = WatchHistoryItem(slugOrId: slugOrId, title: title, poster: poster, category: category, season: season, episode: episode, updatedAt: Date())
        list.insert(entry, at: 0)
        if list.count > 16 { list = Array(list.prefix(16)) }
        continueWatching = list
        if let encoded = try? JSONEncoder().encode(list) {
            UserDefaults.standard.set(encoded, forKey: historyKey)
        }
    }

    func removeFromContinueWatching(item: WatchHistoryItem) {
        continueWatching.removeAll { $0.id == item.id }
        if let encoded = try? JSONEncoder().encode(continueWatching) {
            UserDefaults.standard.set(encoded, forKey: historyKey)
        }
    }

    func selectCategory(_ cat: MediaCategory) {
        selectedCategory = cat
        reloadCatalog()
    }

    func selectGenre(_ chip: GenreChip) {
        selectedGenre = chip
        reloadCatalog()
    }

    func reloadCatalog() {
        isLoading = true
        let cat = selectedCategory
        let gen = selectedGenre
        Task {
            self.items = await AutonomousStreamingEngine.shared.fetchCatalog(category: cat, genre: gen)
            self.isLoading = false
        }
    }

    func performSearch() {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { reloadCatalog(); return }
        isLoading = true
        let cat = selectedCategory
        Task {
            self.items = await AutonomousStreamingEngine.shared.search(query: q, category: cat)
            self.isLoading = false
        }
    }

    func openItem(_ item: MediaCardItem) {
        if item.category == .movies {
            startStream(category: .movies, slugOrId: item.slugOrId, season: 1, ep: 1, title: item.title, poster: item.poster)
            return
        }
        isLoading = true
        Task {
            self.selectedDetail = await AutonomousStreamingEngine.shared.fetchDetail(item: item)
            self.isLoading = false
        }
    }

    func startStream(category: MediaCategory, slugOrId: String, season: Int, ep: Int, title: String, poster: String) {
        currentCategory = category
        currentSlugOrId = slugOrId
        currentSeason = season
        currentEpisode = ep
        nowPlayingTitle = category == .movies ? title : (category == .series ? "\(title) • T\(season):E\(ep)" : "\(title) • Ep \(ep)")
        isResolvingStream = true
        isPlaying = true
        
        saveToContinueWatching(slugOrId: slugOrId, title: title, poster: poster, category: category, season: season, episode: ep)

        Task {
            let servers = await AutonomousStreamingEngine.shared.resolveStreams(category: category, slugOrId: slugOrId, season: season, episode: ep)
            self.availableServers = servers
            self.isResolvingStream = false
            if let first = servers.first {
                activateServer(first)
            }
        }
    }

    func activateServer(_ server: StreamServerOption) {
        selectedServer = server
        avPlayer?.pause()
        
        if server.isDirectHLS, let streamURL = URL(string: server.url) {
            activeWebServer = nil
            let asset = AVURLAsset(url: streamURL, options: [
                "AVURLAssetHTTPHeaderFieldsKey": [
                    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
                    "Referer": server.referer
                ]
            ])
            let playerItem = AVPlayerItem(asset: asset)
            playerItem.preferredForwardBufferDuration = 60.0
            let player = AVPlayer(playerItem: playerItem)
            self.avPlayer = player
            player.play()
        } else {
            self.avPlayer = nil
            self.activeWebServer = server
        }
    }

    func stopPlayback() {
        avPlayer?.pause()
        avPlayer = nil
        activeWebServer = nil
        isPlaying = false
    }
}

// MARK: - 5. INTERFAZ MINIMALISTA APPLE TV / iOS (100% AUTÓNOMA)
@main
struct SoberanoHubApp: App {
    var body: some Scene {
        WindowGroup {
            SoberanoMinimalHomeView()
                .preferredColorScheme(.dark)
        }
    }
}

struct SoberanoMinimalHomeView: View {
    @StateObject private var vm = SoberanoAutonomousViewModel()

    let gridLayout = [
        GridItem(.adaptive(minimum: 145, maximum: 200), spacing: 18)
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    
                    HStack(spacing: 10) {
                        ForEach(MediaCategory.allCases) { cat in
                            let active = vm.selectedCategory == cat
                            Button {
                                vm.selectCategory(cat)
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: cat.icon)
                                        .font(.subheadline)
                                    Text(cat.rawValue)
                                        .font(.subheadline.bold())
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 11)
                                .background(active ? Color.blue : Color.white.opacity(0.08))
                                .foregroundColor(.white)
                                .cornerRadius(14)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 20)

                    if vm.isPlaying {
                        VStack(alignment: .leading, spacing: 12) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 20)
                                    .fill(Color.black)
                                    .frame(height: 300)

                                if vm.isResolvingStream {
                                    VStack(spacing: 12) {
                                        ProgressView()
                                            .scaleEffect(1.3)
                                            .tint(.blue)
                                        Text("Conectando stream directo desde tu iPhone (0 Servidor PC)...")
                                            .font(.caption)
                                            .foregroundColor(.secondary)
                                    }
                                } else if let player = vm.avPlayer {
                                    VideoPlayer(player: player)
                                        .frame(height: 300)
                                        .clipShape(RoundedRectangle(cornerRadius: 20))
                                } else if let webSrv = vm.activeWebServer {
                                    ShieldedWebPlayerView(urlString: webSrv.url, referer: webSrv.referer)
                                        .frame(height: 300)
                                        .clipShape(RoundedRectangle(cornerRadius: 20))
                                }
                            }
                            .shadow(color: .black.opacity(0.6), radius: 18, x: 0, y: 10)

                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(vm.nowPlayingTitle)
                                        .font(.headline.bold())
                                    Text(vm.avPlayer != nil ? "⚡ AVPlayer Nativo iOS (PiP & AirPlay • 100% Autónomo)" : "🛡️ Reproductor Blindado Sin Popups (100% Autónomo)")
                                        .font(.caption2)
                                        .foregroundColor(.green)
                                }
                                Spacer()
                                if vm.currentCategory != .movies {
                                    Button {
                                        let baseTitle = vm.nowPlayingTitle.components(separatedBy: " •").first ?? vm.currentSlugOrId
                                        vm.startStream(category: vm.currentCategory, slugOrId: vm.currentSlugOrId, season: vm.currentSeason, ep: vm.currentEpisode + 1, title: baseTitle, poster: "")
                                    } label: {
                                        Label("Sig. Ep", systemImage: "forward.end.fill")
                                            .font(.caption.bold())
                                    }
                                    .buttonStyle(.bordered)
                                    .tint(.blue)
                                }

                                Button("Cerrar") {
                                    vm.stopPlayback()
                                }
                                .font(.caption.bold())
                                .buttonStyle(.borderedProminent)
                                .tint(.red)
                            }

                            if vm.availableServers.count > 1 {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        ForEach(vm.availableServers) { srv in
                                            Button {
                                                vm.activateServer(srv)
                                            } label: {
                                                Text(srv.name)
                                                    .font(.caption.weight(.semibold))
                                                    .padding(.horizontal, 12)
                                                    .padding(.vertical, 6)
                                                    .background(vm.selectedServer == srv ? Color.blue : Color.white.opacity(0.1))
                                                    .foregroundColor(.white)
                                                    .cornerRadius(10)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.horizontal, 20)
                    }

                    if !vm.continueWatching.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Label("Continuar Viendo", systemImage: "play.circle.fill")
                                .font(.title3.bold())
                                .foregroundColor(.white)
                                .padding(.horizontal, 20)

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 16) {
                                    ForEach(vm.continueWatching) { item in
                                        Button {
                                            vm.startStream(category: item.category, slugOrId: item.slugOrId, season: item.season, ep: item.episode, title: item.title, poster: item.poster)
                                        } label: {
                                            VStack(alignment: .leading, spacing: 6) {
                                                AsyncImage(url: URL(string: item.poster)) { phase in
                                                    if let img = phase.image {
                                                        img.resizable().aspectRatio(16/9, contentMode: .fill)
                                                    } else {
                                                        Color.gray.opacity(0.25)
                                                    }
                                                }
                                                .frame(width: 205, height: 115)
                                                .clipShape(RoundedRectangle(cornerRadius: 14))
                                                .overlay(alignment: .bottomLeading) {
                                                    HStack(spacing: 6) {
                                                        Image(systemName: "play.fill")
                                                            .font(.caption2)
                                                        Text(item.category == .movies ? "Película" : "Ep \(item.episode)")
                                                            .font(.caption.bold())
                                                    }
                                                    .padding(.horizontal, 10)
                                                    .padding(.vertical, 5)
                                                    .background(.ultraThinMaterial)
                                                    .cornerRadius(8)
                                                    .padding(8)
                                                }

                                                Text(item.title)
                                                    .font(.subheadline.weight(.semibold))
                                                    .lineLimit(1)
                                                    .frame(width: 205, alignment: .leading)
                                                    .foregroundColor(.white)
                                            }
                                        }
                                        .buttonStyle(.plain)
                                        .contextMenu {
                                            Button("Quitar de Continuar Viendo", role: .destructive) {
                                                vm.removeFromContinueWatching(item: item)
                                            }
                                        }
                                    }
                                }
                                .padding(.horizontal, 20)
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 12) {
                        Text("Explorar por Género")
                            .font(.title3.bold())
                            .padding(.horizontal, 20)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 10) {
                                ForEach(AutonomousStreamingEngine.genres) { chip in
                                    let isSelected = vm.selectedGenre == chip
                                    Button {
                                        vm.selectGenre(chip)
                                    } label: {
                                        HStack(spacing: 6) {
                                            Image(systemName: chip.icon)
                                                .font(.caption)
                                            Text(chip.name)
                                                .font(.subheadline.weight(.semibold))
                                        }
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 10)
                                        .background(isSelected ? Color.blue : Color.white.opacity(0.08))
                                        .foregroundColor(.white)
                                        .clipShape(Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 20)
                        }
                    }

                    VStack(alignment: .leading, spacing: 14) {
                        HStack {
                            Text(vm.searchQuery.isEmpty ? "\(vm.selectedCategory.rawValue) • \(vm.selectedGenre.name)" : "Resultados de búsqueda")
                                .font(.title3.bold())
                            Spacer()
                            if vm.isLoading { ProgressView() }
                        }
                        .padding(.horizontal, 20)

                        LazyVGrid(columns: gridLayout, spacing: 20) {
                            ForEach(vm.items) { item in
                                Button {
                                    vm.openItem(item)
                                } label: {
                                    VStack(alignment: .leading, spacing: 8) {
                                        AsyncImage(url: URL(string: item.poster)) { phase in
                                            if let img = phase.image {
                                                img.resizable().aspectRatio(2/3, contentMode: .fill)
                                            } else {
                                                Color.gray.opacity(0.2).aspectRatio(2/3, contentMode: .fill)
                                            }
                                        }
                                        .clipShape(RoundedRectangle(cornerRadius: 14))
                                        .overlay(alignment: .topTrailing) {
                                            if let b = item.badge {
                                                Text(b)
                                                    .font(.caption2.bold())
                                                    .padding(.horizontal, 8)
                                                    .padding(.vertical, 4)
                                                    .background(.ultraThinMaterial)
                                                    .cornerRadius(8)
                                                    .padding(8)
                                            }
                                        }

                                        Text(item.title)
                                            .font(.subheadline.weight(.semibold))
                                            .lineLimit(1)
                                            .foregroundColor(.white)
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 20)
                    }
                }
                .padding(.vertical, 16)
            }
            .background(Color(red: 0.03, green: 0.04, blue: 0.06).ignoresSafeArea())
            .navigationTitle("Soberano Hub")
            .searchable(text: $vm.searchQuery, prompt: "Buscar en \(vm.selectedCategory.rawValue)...")
            .onSubmit(of: .search) {
                vm.performSearch()
            }
            .sheet(item: $vm.selectedDetail) { detail in
                MediaDetailSheetView(detail: detail) { seasonNum, epNum in
                    vm.startStream(category: detail.category, slugOrId: detail.slugOrId, season: seasonNum, ep: epNum, title: detail.title, poster: detail.poster)
                }
            }
        }
    }
}

// MARK: - 6. HOJA DE TEMPORADAS Y EPISODIOS
struct MediaDetailSheetView: View {
    let detail: MediaFullDetail
    let onPlay: (Int, Int) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selectedSeason: Int = 1

    let epGrid = [
        GridItem(.adaptive(minimum: 82, maximum: 110), spacing: 10)
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack(alignment: .top, spacing: 16) {
                        AsyncImage(url: URL(string: detail.poster)) { phase in
                            if let img = phase.image {
                                img.resizable().aspectRatio(2/3, contentMode: .fill)
                            } else {
                                Color.gray.opacity(0.25)
                            }
                        }
                        .frame(width: 120, height: 180)
                        .clipShape(RoundedRectangle(cornerRadius: 14))

                        VStack(alignment: .leading, spacing: 10) {
                            Text(detail.title)
                                .font(.title3.bold())
                            Text("\(detail.totalEpisodes) Episodios • 100% Autónomo")
                                .font(.subheadline.weight(.semibold))
                                .foregroundColor(.blue)
                            Text(detail.synopsis)
                                .font(.caption)
                                .foregroundColor(.secondary)
                                .lineLimit(5)

                            Button {
                                dismiss()
                                onPlay(selectedSeason, 1)
                            } label: {
                                Label("Reproducir Ep 1", systemImage: "play.fill")
                                    .font(.subheadline.bold())
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.blue)
                        }
                    }

                    if detail.totalSeasons > 1 {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(1...detail.totalSeasons, id: \.self) { s in
                                    Button("Temporada \(s)") {
                                        selectedSeason = s
                                    }
                                    .font(.caption.bold())
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(selectedSeason == s ? Color.blue : Color.white.opacity(0.1))
                                    .foregroundColor(.white)
                                    .cornerRadius(10)
                                }
                            }
                        }
                    }

                    Divider()

                    Text("Seleccionar Episodio (1 - \(detail.totalEpisodes))")
                        .font(.headline)

                    LazyVGrid(columns: epGrid, spacing: 10) {
                        ForEach(1...detail.totalEpisodes, id: \.self) { ep in
                            Button {
                                dismiss()
                                onPlay(selectedSeason, ep)
                            } label: {
                                Text("Ep \(ep)")
                                    .font(.subheadline.weight(.semibold))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(Color.white.opacity(0.08))
                                    .foregroundColor(.white)
                                    .cornerRadius(10)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(20)
            }
            .navigationTitle("Episodios")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cerrar") { dismiss() }
                }
            }
        }
        .preferredColorScheme(.dark)
    }
}
