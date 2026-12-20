import Foundation

/// Alamat server VCall yang dipakai perangkat ini. VCall dipasang sendiri-sendiri (lihat README),
/// jadi tidak ada alamat bawaan: aplikasi menanyakannya saat pertama dibuka, lalu mengingatnya.
enum Server {
    private static let key = "vcall.server"

    static var saved: String? {
        let value = UserDefaults.standard.string(forKey: key)
        return (value?.isEmpty ?? true) ? nil : value
    }

    static func save(_ url: String) {
        UserDefaults.standard.set(url, forKey: key)
    }

    /// Alamat yang diketik pengguna, dirapikan jadi "https://host" tanpa garis miring di belakang,
    /// atau nil kalau bukan alamat yang masuk akal. http:// hanya untuk alamat di jaringan sendiri,
    /// karena kamera dan mikrofon tidak jalan di halaman yang tidak terenkripsi.
    static func clean(_ typed: String) -> String? {
        var text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard let parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty else { return nil }
        if !host.contains(".") && host != "localhost" { return nil }
        let local = host == "localhost" || host == "127.0.0.1"
            || host.hasPrefix("192.168.") || host.hasPrefix("10.")
        if scheme == "http" && !local { return nil }
        if scheme != "http" && scheme != "https" { return nil }
        let port = parts.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }
}
