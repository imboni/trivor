import Foundation
import CoreFoundation
import Darwin

/// Converts glTF JSON into the same immutable GLB payload used by both WebKit
/// renderers. Resource names never enter a URL handler or a network request.
struct GltfSnapshot {
    private typealias Object = [String: Any]
    private enum Resource {
        case embedded(Substring)
        case sidecar(String)
    }
    private struct Segment {
        let resource: Resource
        let offset: Int
        let count: Int
    }
    private struct Buffer {
        let index: Int
        let offset: Int
        let length: Int
    }

    private let source: URL
    private let limits: PreviewBudgetLimits
    private var directory: Int32 = -1
    private var inputBytes = 0
    private var binaryBytes = 0
    private var segments: [Segment] = []
    private static let meshopt = "EXT_meshopt_compression"
    private static let imageTypes = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "webp": "image/webp", "ktx2": "image/ktx2"
    ]

    init(source: URL, limits: PreviewBudgetLimits) {
        self.source = source
        self.limits = limits
    }

    /// Budget arithmetic uses only bounded integers. NSNumber also bridges
    /// booleans, so a naïve cast to Int would accept a boolean as a buffer ID.
    private static func integer(_ value: Any?) throws -> Int {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
              let result = Int(exactly: n.doubleValue), (0...Int(UInt32.max)).contains(result)
        else { throw PreviewFailure.invalid }
        return result
    }

    private static func entries(_ value: Any?, maximum: Int) throws -> [Object] {
        guard let value else { return [] }
        guard let list = value as? [Any] else { throw PreviewFailure.invalid }
        guard list.count <= maximum else { throw PreviewLimitFailure(metric: .entries, actual: list.count, limit: maximum) }
        guard let objects = list as? [Object] else { throw PreviewFailure.invalid }
        return objects
    }

    private static func aligned(_ value: Int) -> Int { (value + 3) & ~3 }

    private func checkSize(_ size: Int) throws {
        guard size <= limits.file else { throw PreviewLimitFailure(metric: .file, actual: size, limit: limits.file) }
    }

    /// Accept one URI component, including percent-encoded spaces, Unicode,
    /// '#' and '%'. Never split a decoded name or decode it a second time.
    private static func filename(_ uri: String) throws -> String {
        let component = uri.hasPrefix("./") ? String(uri.dropFirst(2)) : uri
        guard !component.contains("#"), !component.contains("?"),
              let name = component.removingPercentEncoding, !name.isEmpty,
              name != ".", name != "..",
              !name.unicodeScalars.contains(where: {
                  $0 == "/" || $0 == "\\" || $0 == ":" || CharacterSet.controlCharacters.contains($0)
              }),
              name.utf8.count <= Int(NAME_MAX) else { throw PreviewFailure.externalResources }
        return name
    }

    /// Anchor lookups to the selected directory. A single component + nofollow
    /// excludes traversal and symlinks even if a sibling is replaced after stat.
    private mutating func sidecarSize(_ name: String) throws -> Int {
        if directory < 0 {
            directory = source.deletingLastPathComponent().withUnsafeFileSystemRepresentation { path in
                guard let path else { return -1 }
                return Darwin.open(path, O_SEARCH | O_CLOEXEC)
            }
            guard directory >= 0 else { throw PreviewFailure.missingSidecar }
        }
        var info = stat()
        guard fstatat(directory, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw PreviewFailure.missingSidecar }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0 else { throw PreviewFailure.externalResources }
        guard info.st_size <= limits.file else {
            throw PreviewLimitFailure(metric: .file, actual: Int(info.st_size), limit: limits.file)
        }
        return Int(info.st_size)
    }

    /// Plan the layout first. No external payload is allocated until both
    /// aggregate source and packed-output sizes have been checked.
    private mutating func plan(_ uri: String, image: Bool) throws -> (Segment, String?) {
        let resource: Resource
        let count: Int
        let mime: String?
        if uri.hasPrefix("data:") {
            guard let comma = uri.firstIndex(of: ","), uri[..<comma].utf8.count < 64 else { throw PreviewFailure.invalid }
            let header = uri[..<comma].lowercased()
            guard header.hasSuffix(";base64") else { throw PreviewFailure.unsupported }
            let type = String(header.dropFirst(5).dropLast(7))
            if image {
                guard Self.imageTypes.values.contains(type) else { throw PreviewFailure.unsupported }
                mime = type
            } else {
                guard ["application/octet-stream", "application/gltf-buffer"].contains(type) else { throw PreviewFailure.unsupported }
                mime = nil
            }
            let body = uri[uri.index(after: comma)...]
            let length = body.utf8.count
            guard length > 0, length % 4 == 0 else { throw PreviewFailure.invalid }
            count = length / 4 * 3 - (body.hasSuffix("==") ? 2 : body.hasSuffix("=") ? 1 : 0)
            resource = .embedded(body)
        } else {
            let name = try Self.filename(uri)
            let ext = (name as NSString).pathExtension.lowercased()
            if image {
                guard let type = Self.imageTypes[ext] else { throw PreviewFailure.externalResources }
                mime = type
            } else {
                guard ["bin", "buffer", "glbin"].contains(ext) else { throw PreviewFailure.externalResources }
                mime = nil
            }
            count = try sidecarSize(name)
            inputBytes += count
            try checkSize(inputBytes)
            resource = .sidecar(name)
        }
        guard count > 0 else { throw PreviewFailure.invalid }
        let segment = Segment(resource: resource, offset: Self.aligned(binaryBytes), count: count)
        binaryBytes = segment.offset + count
        try checkSize(binaryBytes)
        segments.append(segment)
        return (segment, mime)
    }

    private static func remap(_ view: inout Object, buffers: [Buffer], virtualAllowed: Bool) throws {
        let index = try integer(view["buffer"])
        let offset = try integer(view["byteOffset"] ?? 0)
        let length = try integer(view["byteLength"])
        guard index < buffers.count, length > 0 else { throw PreviewFailure.invalid }
        let buffer = buffers[index]
        guard (virtualAllowed || buffer.index == 0), offset + length <= buffer.length else { throw PreviewFailure.invalid }
        view["buffer"] = buffer.index
        view["byteOffset"] = buffer.offset + offset
    }

    private mutating func convert(_ doc: inout Object, isCancelled: () -> Bool) throws {
        guard (doc["asset"] as? Object)?["version"] as? String == "2.0" else { throw PreviewFailure.invalid }
        let originals = try Self.entries(doc["buffers"], maximum: 64)
        var views = try Self.entries(doc["bufferViews"], maximum: limits.nodes)
        var images = try Self.entries(doc["images"], maximum: 256)
        var mappings: [Buffer] = []
        var virtual: [Object] = []
        let required = (doc["extensionsRequired"] as? [String])?.contains(Self.meshopt) == true
        var geometry = 0
        for buffer in originals {
            if isCancelled() { throw PreviewFailure.cancelled }
            let length = try Self.integer(buffer["byteLength"])
            guard length > 0 else { throw PreviewFailure.invalid }
            geometry += length
            guard geometry <= limits.geometry else { throw PreviewLimitFailure(metric: .geometry, actual: geometry, limit: limits.geometry) }
            if let uri = buffer["uri"] as? String {
                let (segment, _) = try plan(uri, image: false)
                guard segment.count == length else { throw PreviewFailure.invalid }
                mappings.append(Buffer(index: 0, offset: segment.offset, length: length))
            } else {
                // A required meshopt stream may use a virtual fallback without
                // an explicit tag. Only compressed views may refer to it.
                guard buffer["uri"] == nil, required else { throw PreviewFailure.invalid }
                virtual.append(["byteLength": length, "extensions": [Self.meshopt: ["fallback": true]]])
                mappings.append(Buffer(index: virtual.count, offset: 0, length: length))
            }
        }
        for i in views.indices {
            if i % 256 == 0 && isCancelled() { throw PreviewFailure.cancelled }
            var extensions = views[i]["extensions"] as? Object
            let compressed = extensions?[Self.meshopt] as? Object
            try Self.remap(&views[i], buffers: mappings, virtualAllowed: compressed != nil)
            if var packed = compressed {
                try Self.remap(&packed, buffers: mappings, virtualAllowed: false)
                extensions?[Self.meshopt] = packed
                views[i]["extensions"] = extensions
            }
        }
        let originalViewCount = views.count
        for i in images.indices {
            if isCancelled() { throw PreviewFailure.cancelled }
            if let uri = images[i]["uri"] as? String {
                guard images[i]["bufferView"] == nil else { throw PreviewFailure.invalid }
                let (segment, type) = try plan(uri, image: true)
                guard let type, images[i]["mimeType"] == nil || images[i]["mimeType"] as? String == type else {
                    throw PreviewFailure.invalid
                }
                images[i].removeValue(forKey: "uri")
                images[i]["mimeType"] = type
                images[i]["bufferView"] = views.count
                views.append(["buffer": 0, "byteOffset": segment.offset, "byteLength": segment.count])
            } else {
                guard images[i]["uri"] == nil, try Self.integer(images[i]["bufferView"]) < originalViewCount,
                      let type = images[i]["mimeType"] as? String, Self.imageTypes.values.contains(type) else { throw PreviewFailure.invalid }
            }
        }
        if !views.isEmpty { doc["bufferViews"] = views }
        if !images.isEmpty { doc["images"] = images }
        if binaryBytes > 0 { doc["buffers"] = [["byteLength": binaryBytes]] + virtual }
        else if !originals.isEmpty { throw PreviewFailure.invalid }
    }

    private func append(_ segment: Segment, to output: inout Data, isCancelled: () -> Bool) throws {
        switch segment.resource {
        case .embedded(let body):
            guard let bytes = Data(base64Encoded: String(body)), bytes.count == segment.count else { throw PreviewFailure.invalid }
            output.append(bytes)
        case .sidecar(let name):
            let fd = openat(directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else { throw PreviewFailure.missingSidecar }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? handle.close() }
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
                  info.st_size == segment.count else { throw PreviewFailure.missingSidecar }
            var remaining = segment.count
            do {
                while remaining > 0 {
                    if isCancelled() { throw PreviewFailure.cancelled }
                    guard let bytes = try handle.read(upToCount: min(remaining, 1024 * 1024)), !bytes.isEmpty else {
                        throw PreviewFailure.missingSidecar
                    }
                    output.append(bytes)
                    remaining -= bytes.count
                }
                guard try handle.read(upToCount: 1)?.isEmpty != false else { throw PreviewFailure.missingSidecar }
            } catch let failure as PreviewFailure { throw failure }
            catch { throw PreviewFailure.missingSidecar }
        }
    }

    mutating func pack(_ input: Data, isCancelled: () -> Bool) throws -> Data {
        defer { if directory >= 0 { Darwin.close(directory) } }
        inputBytes = input.count
        guard var doc = (try? JSONSerialization.jsonObject(with: input)) as? Object else { throw PreviewFailure.invalid }
        try convert(&doc, isCancelled: isCancelled)
        if isCancelled() { throw PreviewFailure.cancelled }
        guard var json = try? JSONSerialization.data(withJSONObject: doc, options: [.withoutEscapingSlashes]) else { throw PreviewFailure.invalid }
        while json.count % 4 != 0 { json.append(0x20) }
        guard json.count <= limits.json else { throw PreviewLimitFailure(metric: .json, actual: json.count, limit: limits.json) }
        let size = 20 + json.count + (binaryBytes == 0 ? 0 : 8 + Self.aligned(binaryBytes))
        try checkSize(size)
        if isCancelled() { throw PreviewFailure.cancelled }
        var output = Data(capacity: size)
        func word(_ n: Int) {
            var value = UInt32(n).littleEndian
            withUnsafeBytes(of: &value) { output.append(contentsOf: $0) }
        }
        word(0x46546C67); word(2); word(size); word(json.count); word(0x4E4F534A)
        output.append(json)
        if binaryBytes > 0 {
            word(Self.aligned(binaryBytes)); word(0x004E4942)
            let start = output.count
            for segment in segments {
                if isCancelled() { throw PreviewFailure.cancelled }
                while output.count < start + segment.offset { output.append(0) }
                try append(segment, to: &output, isCancelled: isCancelled)
            }
            while output.count % 4 != 0 { output.append(0) }
        }
        guard output.count == size else { throw PreviewFailure.invalid }
        return output
    }
}
