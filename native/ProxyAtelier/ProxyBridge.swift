import AppKit
import Darwin
import SystemConfiguration
import WebKit

final class ProxyBridge: NSObject, WKScriptMessageHandlerWithReply, URLSessionTaskDelegate {
    struct PageContext {
        let host: String
        let generation = UUID().uuidString

        func matches(_ payload: [String: Any]) -> Bool {
            payload["pageHost"] as? String == host && payload["pageGeneration"] as? String == generation
        }
    }
    private static let helperStatuses: Set<String> = ["updated", "unchanged", "skipped", "not_needed", "dry_run"]
    private static let helperReasons: Set<String> = [
        "quota_read_failed", "incomplete_weekly_window", "invalid_weekly_utilization",
        "invalid_weekly_reset", "stale_or_naive_weekly_reset", "work_credential_unavailable",
        "invalid_reserve_roles", "reserve_roles_unavailable", "reserve_proof_write_failed",
        "priority_write_failed", "priority_write_failed_rollback_incomplete"
    ]
    private(set) var pageContext = PageContext(
        host: UserDefaults.standard.string(forKey: "selectedProxyHost") == "linuxbox2" ? "linuxbox2" : "macbook"
    )
    let hostLabels: [String: String]
    var onSwitchHost: (() -> Void)?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 300
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()
    override init() {
        let computerName = (SCDynamicStoreCopyComputerName(nil, nil) as String?)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let localizedName = Host.current().localizedName?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let localLabel = [computerName, localizedName].compactMap { value in
            value.flatMap { $0.isEmpty ? nil : $0 }
        }.first ?? "Local Mac"
        hostLabels = ["macbook": localLabel, "linuxbox2": "LinuxBox2"]
        super.init()
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              let payload = message.body as? [String: Any], let action = payload["action"] as? String else {
            replyHandler(nil, "Invalid desktop request"); return
        }
        let origin = pageContext
        guard origin.matches(payload) else { replyHandler(nil, "Proxy view changed"); return }
        if action == "switchHost" {
            guard let selection = payload["host"] as? String, ["macbook", "linuxbox2"].contains(selection) else { replyHandler(nil, "Unknown host"); return }
            pageContext = PageContext(host: selection)
            UserDefaults.standard.set(selection, forKey: "selectedProxyHost")
            replyHandler(["ok": true], nil); onSwitchHost?(); return
        }
        if action == "renameAccount" {
            guard let identity = payload["identity"] as? String, identity.count <= 1024,
                  let value = payload["value"] as? String, value.count <= 60,
                  value.rangeOfCharacter(from: .controlCharacters) == nil else { replyHandler(nil, "Invalid display name"); return }
            var names = UserDefaults.standard.dictionary(forKey: "accountDisplayNames") as? [String: String] ?? [:]
            let name = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if name.isEmpty { names.removeValue(forKey: identity) } else { names[identity] = name }
            UserDefaults.standard.set(names, forKey: "accountDisplayNames")
            replyHandler(["ok": true], nil); return
        }
        guard action == "request", let path = payload["path"] as? String,
              !path.contains("://"), !path.contains(".."),
              (path.hasPrefix("/v8/management/") || (path == "/v1/models" && payload["method"] as? String == "GET")),
              let method = payload["method"] as? String,
              ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method) else { replyHandler(nil, "Unsupported management request"); return }
        if origin.host == "linuxbox2" { remote(payload: payload, reply: replyHandler); return }
        if path == "/v8/management/atelier/status" && method == "GET" {
            helperStatus(reply: replyHandler); return
        }
        do {
            let keyFile = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/cliproxyapi/client-keys.json")
            let keys = try JSONSerialization.jsonObject(with: Data(contentsOf: keyFile)) as? [String: String]
            guard let key = keys?[path == "/v1/models" ? "proxy_api_key" : "management_api_key"], !key.isEmpty,
                  let url = URL(string: "http://127.0.0.1:8317" + path), url.host == "127.0.0.1" else { replyHandler(nil, "Local authentication unavailable"); return }
            var request = URLRequest(url: url); request.httpMethod = method
            request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
            for (name, value) in payload["headers"] as? [String: String] ?? [:] where ["content-type", "accept"].contains(name.lowercased()) { request.setValue(value, forHTTPHeaderField: name) }
            if let body = payload["body"] as? String, !body.isEmpty { request.httpBody = Data(base64Encoded: body) }
            session.dataTask(with: request) { data, response, error in
                guard error == nil, let http = response as? HTTPURLResponse, let data = data else { DispatchQueue.main.async { replyHandler(nil, "Local proxy unavailable") }; return }
                let headers = http.allHeaderFields.reduce(into: [String: String]()) { result, entry in if let name = entry.key as? String { result[name.lowercased()] = String(describing: entry.value) } }
                DispatchQueue.main.async { replyHandler(["status": http.statusCode, "headers": headers, "body": data.base64EncodedString()], nil) }
            }.resume()
        } catch { replyHandler(nil, "Local authentication unavailable") }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    private static func latestHelperStatus(_ log: String) -> (status: String?, reason: String?) {
        // LaunchAgent stdout and stderr share the file. A newer error must not revive an older success.
        guard let line = log.split(whereSeparator: \.isNewline).last(where: {
            !$0.trimmingCharacters(in: .whitespaces).isEmpty
        }), let data = line.data(using: .utf8),
              let entry = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let status = entry["status"] as? String, helperStatuses.contains(status) else {
            return (nil, nil)
        }
        let reason = (entry["reason"] as? String).flatMap { helperReasons.contains($0) ? $0 : nil }
        return (status, reason)
    }
    private func helperStatus(reply: @escaping (Any?, String?) -> Void) {
        DispatchQueue.global(qos: .utility).async {
            let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/cliproxyapi/priority-helper.log")
            // Read the mtime first so an append after reading cannot refresh the age of old data.
            let modified = (try? FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate]) as? Date
            let log = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
            let summary = Self.latestHelperStatus(log)
            let task = Process(); task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            task.arguments = ["list"]
            let output = Pipe()
            task.standardOutput = output; task.standardError = FileHandle.nullDevice
            let enabled: Bool
            do {
                try task.run()
                let listing = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                task.waitUntilExit()
                enabled = task.terminationStatus == 0 && listing.split(whereSeparator: \.isNewline).contains { line in
                    let columns = line.split(whereSeparator: \.isWhitespace)
                    return columns.count == 3 && columns[2] == "com.colefarlow.cliproxy-priority"
                }
            } catch { enabled = false }
            let result: [String: Any] = [
                "enabled": enabled,
                "lastRun": modified.map { ISO8601DateFormatter().string(from: $0) } as Any? ?? NSNull(),
                "lastStatus": summary.status as Any? ?? NSNull(),
                "lastReason": summary.reason as Any? ?? NSNull()
            ]
            self.respondJSON(result, reply: reply)
        }
    }
    private func respondJSON(_ result: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let data = try? JSONSerialization.data(withJSONObject: result) else { DispatchQueue.main.async { reply(nil, "Observation unavailable") }; return }
        DispatchQueue.main.async { reply(["status": 200, "headers": ["content-type": "application/json"], "body": data.base64EncodedString()], nil) }
    }
    private static func exchange(_ task: Process, input: Data) throws -> Data {
        let stdin = Pipe(), stdout = Pipe()
        let writer = stdin.fileHandleForWriting, reader = stdout.fileHandleForReading
        task.standardInput = stdin; task.standardOutput = stdout; task.standardError = FileHandle.nullDevice
        // SSH can exit while a large upload is still writing. Let the write throw instead of signaling the app.
        guard fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        try task.run()
        defer {
            try? writer.close()
            try? reader.close()
            if task.isRunning { task.terminate(); task.waitUntilExit() }
        }
        try writer.write(contentsOf: input)
        try writer.close()
        let bytes = try reader.readToEnd() ?? Data()
        task.waitUntilExit()
        return bytes
    }
    private func remote(payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let scriptURL = Bundle.main.url(forResource: "remote_request", withExtension: "py"), let script = try? String(contentsOf: scriptURL, encoding: .utf8), let input = try? JSONSerialization.data(withJSONObject: payload) else { reply(nil, "Remote connection unavailable"); return }
        DispatchQueue.global(qos: .userInitiated).async {
            let task = Process(); task.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
            task.arguments = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "linuxbox2", "python3 -c " + "'" + script.replacingOccurrences(of: "'", with: "'\\''") + "'"]
            do {
                let bytes = try Self.exchange(task, input: input)
                guard task.terminationStatus == 0, let result = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else { DispatchQueue.main.async { reply(nil, "LinuxBox2 connection unavailable") }; return }
                DispatchQueue.main.async { reply(result, nil) }
            } catch { DispatchQueue.main.async { reply(nil, "LinuxBox2 connection unavailable") } }
        }
    }
}
