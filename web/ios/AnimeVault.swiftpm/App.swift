import SwiftUI
import WebKit
import AVKit

@main
struct AnimeVaultApp: App {
    init() {
        configureAudioSession()
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
                .ignoresSafeArea()
        }
    }

    private func configureAudioSession() {
        #if os(iOS)
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [.allowAirPlay, .allowBluetoothHFP])
            try session.setActive(true)
        } catch {
            print("Error configurando AVAudioSession: \(error)")
        }
        #endif
    }
}

struct ContentView: View {
    @AppStorage("server_url") private var serverURL: String = "http://172.20.10.4:9099/ipad"
    @State private var showingSettings: Bool = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            
            NativeWebView(url: URL(string: serverURL)!)
                .ignoresSafeArea()
            
            // Botón sutil de configuración flotante
            VStack {
                HStack {
                    Spacer()
                    Button(action: { showingSettings = true }) {
                        Image(systemName: "gearshape.fill")
                            .font(.system(size: 14))
                            .foregroundColor(.white.opacity(0.35))
                            .padding(10)
                            .background(Circle().fill(Color.black.opacity(0.5)))
                    }
                    .padding(.top, 40)
                    .padding(.trailing, 20)
                }
                Spacer()
            }
        }
        .sheet(isPresented: $showingSettings) {
            SettingsView(serverURL: $serverURL)
        }
    }
}

struct SettingsView: View {
    @Binding var serverURL: String
    @Environment(\.dismiss) private var dismiss
    @State private var tempURL: String = ""

    var body: some View {
        NavigationView {
            Form {
                Section(header: Text("Servidor Soberano Hub")) {
                    TextField("URL del Servidor", text: $tempURL)
                        .autocapitalization(.none)
                        .disableAutocorrection(true)
                    
                    Button("Restablecer a IP LAN (172.20.10.4)") {
                        tempURL = "http://172.20.10.4:9099/ipad"
                    }
                    Button("Usar Nombre Bonjour (mDNS)") {
                        tempURL = "http://MacBook-Air-de-Daniel.local:9099/ipad"
                    }
                }
            }
            .navigationTitle("Configuración")
            .navigationBarItems(
                leading: Button("Cancelar") { dismiss() },
                trailing: Button("Guardar") {
                    serverURL = tempURL
                    dismiss()
                }
            )
            .onAppear {
                tempURL = serverURL
            }
        }
    }
}

#if os(iOS)
struct NativeWebView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let prefs = WKWebpagePreferences()
        prefs.allowsContentJavaScript = true

        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences = prefs
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false

        let request = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15)
        webView.load(request)
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
#else
struct NativeWebView: View {
    let url: URL
    var body: some View {
        Text("Ejecución exclusiva en iOS")
    }
}
#endif
