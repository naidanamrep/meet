import UIKit
import WebKit

/**
 VCall di iPhone dan iPad: satu WKWebView yang membuka server VCall milik pengguna sendiri.

 Yang ditambahkan aplikasi ini di atas halaman webnya hanya hal-hal yang tidak bisa dilakukan
 sebuah tab Safari:

   - memberi kamera dan mikrofon ke halaman tanpa bertanya dua kali;
   - menahan layar tetap menyala selama panggilan;
   - membuka login Google di Safari, karena Google menolak login dari dalam WebView.

 Panggilan masuk saat aplikasi ditutup belum ada di sini: iOS hanya mengizinkannya lewat VoIP push
 dan CallKit, yang butuh akun Apple Developer berbayar. Sampai itu ada, pakai VCall sebagai PWA
 dari Safari, yang sudah mendukung Web Push sejak iOS 16.4.
 */
final class MainViewController: UIViewController {
    private var web: WKWebView?
    private var server: String?
    private var form: UIView?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.059, green: 0.067, blue: 0.082, alpha: 1)
        server = Server.saved
        if let server {
            openServer(server)
        } else {
            askServer()
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    // MARK: - Alamat server

    func askServer() {
        let box = UIStackView()
        box.axis = .vertical
        box.spacing = 12
        box.translatesAutoresizingMaskIntoConstraints = false

        let title = UILabel()
        title.text = "Alamat server VCall"
        title.textColor = UIColor(white: 0.91, alpha: 1)
        title.font = .systemFont(ofSize: 22, weight: .semibold)

        let hint = UILabel()
        hint.text = "VCall dipasang sendiri. Isi alamat server yang Anda atau keluarga Anda pakai, "
            + "misalnya vcall.domainmu.com."
        hint.textColor = UIColor(white: 0.62, alpha: 1)
        hint.font = .systemFont(ofSize: 15)
        hint.numberOfLines = 0

        let field = UITextField()
        field.placeholder = "vcall.domainmu.com"
        field.text = server
        field.borderStyle = .roundedRect
        field.keyboardType = .URL
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.returnKeyType = .go

        let go = UIButton(type: .system)
        go.setTitle("Buka", for: .normal)
        go.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        go.backgroundColor = UIColor(red: 0.184, green: 0.427, blue: 0.965, alpha: 1)
        go.setTitleColor(.white, for: .normal)
        go.layer.cornerRadius = 10
        go.heightAnchor.constraint(equalToConstant: 48).isActive = true

        let open: () -> Void = { [weak self] in
            guard let self else { return }
            guard let clean = Server.clean(field.text ?? "") else {
                let alert = UIAlertController(title: "Alamat itu belum benar",
                                              message: "Contoh: vcall.domainmu.com",
                                              preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(alert, animated: true)
                return
            }
            Server.save(clean)
            self.server = clean
            self.form?.removeFromSuperview()
            self.form = nil
            if let web = self.web {
                web.isHidden = false
                web.load(URLRequest(url: URL(string: clean + "/")!))
            } else {
                self.openServer(clean)
            }
        }
        go.addAction(UIAction { _ in open() }, for: .touchUpInside)
        field.addAction(UIAction { _ in open() }, for: .editingDidEndOnExit)

        [title, hint, field, go].forEach { box.addArrangedSubview($0) }
        box.setCustomSpacing(20, after: hint)
        box.setCustomSpacing(20, after: field)

        let holder = UIView()
        holder.backgroundColor = view.backgroundColor
        holder.translatesAutoresizingMaskIntoConstraints = false
        holder.addSubview(box)
        view.addSubview(holder)
        web?.isHidden = true
        form = holder

        NSLayoutConstraint.activate([
            holder.topAnchor.constraint(equalTo: view.topAnchor),
            holder.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            holder.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            holder.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            box.centerYAnchor.constraint(equalTo: holder.centerYAnchor),
            box.leadingAnchor.constraint(equalTo: holder.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            box.trailingAnchor.constraint(equalTo: holder.safeAreaLayoutGuide.trailingAnchor, constant: -24),
        ])
    }

    // MARK: - Halaman VCall

    private func openServer(_ url: String) {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        // Video lawan bicara harus langsung jalan, tanpa ketukan dulu.
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.add(self, name: "vcall")
        config.userContentController.addUserScript(WKUserScript(
            source: Self.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let web = WKWebView(frame: view.bounds, configuration: config)
        web.translatesAutoresizingMaskIntoConstraints = false
        web.isOpaque = false
        web.backgroundColor = view.backgroundColor
        web.scrollView.backgroundColor = view.backgroundColor
        web.scrollView.bounces = false
        web.allowsBackForwardNavigationGestures = false
        web.uiDelegate = self
        web.navigationDelegate = self
        if #available(iOS 16.4, *) { web.isInspectable = false }
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        self.web = web
        web.load(URLRequest(url: URL(string: url + "/")!))
    }

    /// window.VCallNative, bentuknya sama dengan yang ada di aplikasi Android, supaya app.js
    /// tidak perlu tahu ia berjalan di platform yang mana.
    private static let bridgeScript: String = {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        return """
        window.VCallNative = {
          version: function () { return "\(version)"; },
          keepAwake: function (on) { window.webkit.messageHandlers.vcall.postMessage({ name: "keepAwake", on: !!on }); },
          stayConnected: function (on) { window.webkit.messageHandlers.vcall.postMessage({ name: "stayConnected", on: !!on }); },
          openExternal: function (url) { window.webkit.messageHandlers.vcall.postMessage({ name: "openExternal", url: String(url) }); },
          changeServer: function () { window.webkit.messageHandlers.vcall.postMessage({ name: "changeServer" }); }
        };
        """
    }()

    private func sameServer(_ url: URL?) -> Bool {
        guard let host = url?.host?.lowercased(), let mine = URL(string: server ?? "")?.host?.lowercased() else {
            return false
        }
        return host == mine
    }

    fileprivate func openExternal(_ text: String) {
        guard let url = URL(string: text), let scheme = url.scheme,
              scheme == "https" || scheme == "http" else { return }
        UIApplication.shared.open(url)
    }

    fileprivate func showProblem(_ what: String) {
        let alert = UIAlertController(title: what,
                                      message: "Periksa koneksi internet, lalu coba lagi. Bila alamatnya salah, ganti di bawah.",
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Coba lagi", style: .default) { [weak self] _ in
            guard let self, let server = self.server else { return }
            self.web?.load(URLRequest(url: URL(string: server + "/")!))
        })
        alert.addAction(UIAlertAction(title: "Ganti alamat server", style: .default) { [weak self] _ in
            self?.askServer()
        })
        present(alert, animated: true)
    }
}

// MARK: - Yang dipanggil halaman

extension MainViewController: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "vcall", let body = message.body as? [String: Any],
              let name = body["name"] as? String else { return }
        switch name {
        case "keepAwake":
            UIApplication.shared.isIdleTimerDisabled = (body["on"] as? Bool) ?? false
        case "stayConnected":
            // iOS tidak mengizinkan aplikasi menjaga sambungan saat ditutup; lihat catatan di atas.
            break
        case "openExternal":
            if let url = body["url"] as? String { openExternal(url) }
        case "changeServer":
            askServer()
        default:
            break
        }
    }
}

// MARK: - WebView

extension MainViewController: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // window.open dari halaman, yang dipakai login Google: Google menolak WebView, jadi Safari.
        if let url = action.request.url { openExternal(url.absoluteString) }
        return nil
    }

    @available(iOS 15.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        // Hanya server sendiri; iOS sudah menanyakan izin kamera dan mikrofon ke pengguna sekali.
        decisionHandler(origin.host.lowercased() == (URL(string: server ?? "")?.host?.lowercased() ?? "")
                        ? .grant : .deny)
    }
}

extension MainViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        if sameServer(url) || url.scheme == "about" {
            decisionHandler(.allow)
        } else {
            openExternal(url.absoluteString)
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showProblem("Tidak bisa membuka " + (URL(string: server ?? "")?.host ?? "server"))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showProblem("Tidak bisa membuka " + (URL(string: server ?? "")?.host ?? "server"))
    }
}
