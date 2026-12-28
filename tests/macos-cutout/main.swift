import AppKit
import ImageIO
import WebKit

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("FAIL \(message)\n".utf8))
    exit(1)
}

// Scan the full decoded PNG. WebKit has swapped red and blue in just a few
// strips of a supersampled image while its centre pixel remained correct.
func verify(_ data: Data, edge: Int) {
    guard data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]),
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
          max(image.width, image.height) == edge else { fail("Invalid \(edge) PNG") }
    let w = image.width, h = image.height
    let info = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    guard let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                                  bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: info), let memory = context.data else { fail("RGBA bitmap") }
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    let rgba = memory.assumingMemoryBound(to: UInt8.self)
    var wrong = 0, opaque = 0
    var left = w, top = h, right = 0, bottom = 0
    for y in 0..<h {
        for x in 0..<w {
            let i = (y * w + x) * 4
            if rgba[i + 3] <= 1 { continue }
            left = min(left, x)
            top = min(top, y)
            right = max(right, x)
            bottom = max(bottom, y)
            if rgba[i + 3] == 255 { opaque += 1 }
            if rgba[i + 3] > 127 && Int(rgba[i + 2]) > Int(rgba[i]) + 20 { wrong += 1 }
        }
    }
    let center = ((h / 2) * w + w / 2) * 4
    let padding = [left, top, w - right - 1, h - bottom - 1]
    guard wrong == 0 else { fail("\(edge) PNG has \(wrong) pixels with inverted red and blue") }
    guard rgba[3] == 0, opaque > w * h / 5, Int(rgba[center]) > Int(rgba[center + 2]) + 20,
          padding.allSatisfy({ abs($0 - 16) <= 3 }) else { fail("\(edge) PNG color, alpha or padding \(padding)") }
    withExtendedLifetime(context) {}
    print("PASS \(w) × \(h) PNG, padding \(padding), zero inverted pixels")
}

final class Harness: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKNavigationDelegate {
    let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true).resolvingSymlinksInPath()
    var pending: Set<Int> = [1024, 2048, 4096]
    let types = ["js": "application/javascript", "css": "text/css", "html": "text/html",
                 "woff2": "font/woff2", "png": "image/png", "svg": "image/svg+xml", "wasm": "application/wasm",
                 "glb": "model/gltf-binary"]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "localhost" else { fail("Unexpected host") }
        let file = root.appendingPathComponent(String(url.path.dropFirst())).resolvingSymlinksInPath()
        guard file.path.hasPrefix(root.path + "/"), let type = types[file.pathExtension],
              let data = try? Data(contentsOf: file) else { fail("Unexpected asset \(url.path)") }
        let headers = ["Content-Type": type, "Access-Control-Allow-Origin": "*"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("WebKit terminated") }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { fail("Malformed test result") }
        if let error = body["error"] as? String { fail(error) }
        if let batch = body["batch"], pending.isEmpty {
            print("PASS four views \(batch) and live camera restoration")
            exit(0)
        }
        guard let edge = body["edge"] as? Int, pending.remove(edge) != nil,
              let encoded = body["png"] as? String, let data = Data(base64Encoded: encoded)
        else { fail("Unexpected or duplicate export") }
        verify(data, edge: edge)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let harness = Harness()
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.userContentController.add(harness, name: "cutout")
config.setURLSchemeHandler(harness, forURLScheme: "tauri")
let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1100, height: 760), configuration: config)
// The interactive app uses requestAnimationFrame, which WebKit can suspend
// indefinitely for unattached views. Never focus or intercept user input.
let window = NSWindow(contentRect: view.frame, styleMask: [.borderless], backing: .buffered, defer: false)
window.contentView = view
window.ignoresMouseEvents = true
window.alphaValue = 0.001
window.orderBack(nil)
view.navigationDelegate = harness
view.load(URLRequest(url: URL(string: "tauri://localhost/index.html")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { fail("WKWebView timeout") }
app.run()
