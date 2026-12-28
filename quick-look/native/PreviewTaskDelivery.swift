import Foundation

/// Main-thread task state, separate from WebKit so cancellation from inside a callback is testable.
final class PreviewTaskDelivery {
    private var active: Set<ObjectIdentifier> = []

    func begin(_ identifier: ObjectIdentifier) { active.insert(identifier) }
    func stop(_ identifier: ObjectIdentifier) { active.remove(identifier) }
    func cancelAll() { active.removeAll() }

    func send(_ identifier: ObjectIdentifier, data: Data, response: () -> Void,
              receive: @escaping (Data) -> Void, finish: @escaping () -> Void) {
        guard active.contains(identifier) else { return }
        response()
        sendBatch(identifier, data: data, start: data.startIndex, receive: receive, finish: finish)
    }

    private func sendBatch(_ identifier: ObjectIdentifier, data: Data, start: Int,
                           receive: @escaping (Data) -> Void, finish: @escaping () -> Void) {
        // Bound each main-queue turn so a replacement, deadline or pressure
        // notification can stop a large transfer before it fills WebKit's IPC queue.
        let end = min(start + 1024 * 1024, data.endIndex)
        for offset in stride(from: start, to: end, by: 64 * 1024) {
            // A WebKit callback can synchronously stop the task or tear down the preview.
            guard active.contains(identifier) else { return }
            receive(data.subdata(in: offset..<min(offset + 64 * 1024, end)))
        }
        guard active.contains(identifier) else { return }
        if end < data.endIndex {
            DispatchQueue.main.async { [weak self] in
                self?.sendBatch(identifier, data: data, start: end, receive: receive, finish: finish)
            }
            return
        }
        active.remove(identifier)
        finish()
    }

    func fail(_ identifier: ObjectIdentifier, callback: () -> Void) {
        guard active.remove(identifier) != nil else { return }
        callback()
    }
}
