// Construct Toolbar: a small floating bar that stays above other windows.
// A light shows whether Construct is up; buttons open, start, stop and restart it, and show
// its status. Drag the bar anywhere; it remembers where. Built by toolbar/build.sh.
import AppKit

let home = NSHomeDirectory()
let project = home + "/Construct"
let statusURL = URL(string: "http://127.0.0.1:8800/api/status")!
let openURL = URL(string: "http://127.0.0.1:8800")!

// ---------------------------------------------------------------- shell + status
@discardableResult
func shell(_ command: String) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/zsh")
    p.arguments = ["-c", command]
    let pipe = Pipe()
    p.standardOutput = pipe; p.standardError = pipe
    do { try p.run() } catch { return (-1, "\(error)") }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(data: data, encoding: .utf8) ?? "")
}

struct Status {
    var up = false, ollama = false
    var loaded: [String] = [], installed = 0
    var cpu: Double?, ram: Int?, ramTotal: Double?, disk: Int?, uptime: Int?
}

func fetchStatus(_ done: @escaping (Status) -> Void) {
    var req = URLRequest(url: statusURL); req.timeoutInterval = 3
    URLSession.shared.dataTask(with: req) { data, resp, _ in
        var s = Status()
        if let data, (resp as? HTTPURLResponse)?.statusCode == 200,
           let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            s.up = true
            s.ollama = j["ollama"] as? Bool ?? false
            s.loaded = (j["running"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
            s.installed = (j["installed"] as? [Any])?.count ?? 0
            s.cpu = j["cpu"] as? Double; s.ram = j["ram"] as? Int
            s.ramTotal = j["ram_total_gb"] as? Double; s.disk = j["disk"] as? Int
            s.uptime = j["uptime_s"] as? Int
        }
        DispatchQueue.main.async { done(s) }
    }.resume()
}

// ---------------------------------------------------------------- the bar
final class Bar: NSObject, NSApplicationDelegate {
    var panel: NSPanel!
    let light = NSView()
    let label = NSTextField(labelWithString: "Construct")
    var buttons: [String: NSButton] = [:]
    var status = Status()
    var busy = false

    func applicationDidFinishLaunching(_ n: Notification) {
        let h: CGFloat = 46
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 360, height: h),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true

        let bg = NSVisualEffectView(frame: panel.contentView!.bounds)
        bg.material = .hudWindow; bg.state = .active; bg.blendingMode = .behindWindow
        bg.wantsLayer = true; bg.layer?.cornerRadius = 14; bg.layer?.masksToBounds = true
        bg.autoresizingMask = [.width, .height]
        panel.contentView = bg

        light.wantsLayer = true; light.layer?.cornerRadius = 5
        light.translatesAutoresizingMaskIntoConstraints = false
        light.widthAnchor.constraint(equalToConstant: 10).isActive = true
        light.heightAnchor.constraint(equalToConstant: 10).isActive = true
        label.font = .systemFont(ofSize: 13, weight: .semibold)
        label.textColor = .labelColor
        label.translatesAutoresizingMaskIntoConstraints = false
        label.widthAnchor.constraint(equalToConstant: 92).isActive = true   // room for "Restarting…"

        let items: [(String, String, String, Selector)] = [
            ("open", "bubble.left.fill", "Open Construct", #selector(openIt)),
            ("start", "play.fill", "Start Construct", #selector(start)),
            ("stop", "stop.fill", "Stop Construct", #selector(stop)),
            ("restart", "arrow.clockwise", "Restart Construct", #selector(restart)),
            ("status", "chart.bar.fill", "Status", #selector(showStatus)),
        ]
        var views: [NSView] = [light, label, spacer(6)]
        for (key, symbol, tip, sel) in items {
            let b = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: tip)!, target: self, action: sel)
            b.bezelStyle = .texturedRounded; b.isBordered = false
            b.toolTip = tip
            b.symbolConfiguration = .init(pointSize: 15, weight: .medium)
            b.contentTintColor = .labelColor
            b.translatesAutoresizingMaskIntoConstraints = false
            b.widthAnchor.constraint(equalToConstant: 30).isActive = true
            buttons[key] = b; views.append(b)
        }
        let close = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close toolbar")!,
                             target: NSApp, action: #selector(NSApplication.terminate(_:)))
        close.isBordered = false; close.toolTip = "Close the toolbar (Construct keeps running)"
        close.symbolConfiguration = .init(pointSize: 10, weight: .semibold)
        close.contentTintColor = .secondaryLabelColor
        views.append(close)

        let row = NSStackView(views: views)
        row.orientation = .horizontal; row.spacing = 6; row.alignment = .centerY
        row.edgeInsets = NSEdgeInsets(top: 0, left: 14, bottom: 0, right: 10)
        row.translatesAutoresizingMaskIntoConstraints = false
        bg.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: bg.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: bg.trailingAnchor),
            row.centerYAnchor.constraint(equalTo: bg.centerYAnchor),
        ])

        bg.layoutSubtreeIfNeeded()
        let width = row.fittingSize.width
        panel.setContentSize(NSSize(width: width, height: h))

        // Remember where the bar was; first time, top-centre of the screen.
        if !panel.setFrameUsingName("ConstructToolbar"), let scr = NSScreen.main?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: scr.midX - width / 2, y: scr.maxY - h - 12))
        }
        panel.setFrameAutosaveName("ConstructToolbar")
        panel.setContentSize(NSSize(width: width, height: h))
        panel.orderFrontRegardless()

        refresh()
        // For checking the look without screen access: CONSTRUCT_TOOLBAR_SNAPSHOT=/path.png
        if let snap = ProcessInfo.processInfo.environment["CONSTRUCT_TOOLBAR_SNAPSHOT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                let v = self.panel.contentView!
                if let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
                    v.cacheDisplay(in: v.bounds, to: rep)
                    try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: snap))
                }
                print("frame", self.panel.frame)
            }
        }
        if ProcessInfo.processInfo.environment["CONSTRUCT_TOOLBAR_TEST"] == "restart" {   // self-test
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.restart() }
        }
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.refresh() }
    }

    // Opening the app again while it runs brings the bar back into view.
    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows: Bool) -> Bool {
        panel.orderFrontRegardless(); return true
    }
    func applicationDidBecomeActive(_ n: Notification) { panel?.orderFrontRegardless() }

    func spacer(_ w: CGFloat) -> NSView {
        let v = NSView(); v.translatesAutoresizingMaskIntoConstraints = false
        v.widthAnchor.constraint(equalToConstant: w).isActive = true; return v
    }

    // ------------------------------------------------------------ status light
    func refresh() {
        fetchStatus { [weak self] s in
            guard let self else { return }
            self.status = s
            self.paint()
        }
    }

    func paint(_ working: String? = nil) {
        let color: NSColor, text: String
        if let working { color = .systemYellow; text = working }
        else if status.up && status.ollama { color = .systemGreen; text = "Construct" }
        else if status.up { color = .systemOrange; text = "Models down" }
        else { color = .systemRed; text = "Stopped" }
        light.layer?.backgroundColor = color.cgColor
        label.stringValue = text
        var tip = status.up ? "Construct is running" : "Construct is not running"
        if let c = status.cpu, let r = status.ram { tip += String(format: "\nCPU %.0f%%  ·  Memory %d%%", c, r) }
        if !status.loaded.isEmpty { tip += "\nLoaded: " + status.loaded.joined(separator: ", ") }
        light.toolTip = tip; label.toolTip = tip
        let idle = working == nil && !busy
        buttons["open"]?.isEnabled = status.up
        buttons["start"]?.isEnabled = idle && !status.up
        buttons["stop"]?.isEnabled = idle && status.up
        buttons["restart"]?.isEnabled = idle
    }

    // Runs a command off the main thread, then waits for Construct to answer (or stop).
    func run(_ working: String, _ command: String, expectUp: Bool, done: ((Int32, String) -> Void)? = nil) {
        busy = true; paint(working)
        DispatchQueue.global().async {
            let r = shell(command)
            for _ in 0..<40 {
                let sem = DispatchSemaphore(value: 0); var up = false
                fetchStatus { s in up = s.up; sem.signal() }
                sem.wait()
                if up == expectUp { break }
                Thread.sleep(forTimeInterval: 0.5)
            }
            DispatchQueue.main.async {
                if ProcessInfo.processInfo.environment["CONSTRUCT_TOOLBAR_TEST"] != nil { print("done", r.0); fflush(stdout) }
                self.busy = false
                self.refresh()
                done?(r.0, r.1)
            }
        }
    }

    // ------------------------------------------------------------ buttons
    @objc func openIt() { NSWorkspace.shared.open(openURL) }

    @objc func start() {
        run("Starting…", "'\(project)/autostart.sh' on", expectUp: true) { code, out in
            if code != 0 { self.alert("Construct didn't start", out) }
        }
    }

    @objc func stop() {
        let a = NSAlert()
        a.messageText = "Stop Construct and its models?"
        a.informativeText = "It stays off, even after a restart, until you press Start (▶)."
        a.addButton(withTitle: "Stop"); a.addButton(withTitle: "Cancel")
        a.alertStyle = .warning
        NSApp.activate(ignoringOtherApps: true)
        guard a.runModal() == .alertFirstButtonReturn else { return }
        run("Stopping…", "'\(project)/autostart.sh' off", expectUp: false)
    }

    @objc func restart() {
        let cmd = "launchctl kickstart -k gui/$(id -u)/local.construct.ollama && launchctl kickstart -k gui/$(id -u)/local.construct.server"
        run("Restarting…", cmd, expectUp: true) { code, _ in
            if code != 0 { self.alert("Construct isn't set to run in the background", "Press Start (▶) first.") }
        }
    }

    @objc func showStatus() {
        fetchStatus { s in
            self.status = s; self.paint()
            var lines: [String] = []
            if !s.up { lines = ["Construct is not running.", "", "Press Start (▶) to start it."] }
            else {
                lines.append("Ollama (models): " + (s.ollama ? "running" : "NOT running"))
                lines.append("Models loaded: " + (s.loaded.isEmpty ? "none" : s.loaded.joined(separator: ", ")))
                lines.append("Models installed: \(s.installed)")
                lines.append("")
                if let c = s.cpu, let r = s.ram, let t = s.ramTotal, let d = s.disk {
                    lines.append(String(format: "CPU %.0f%%   Memory %d%% of %.0f GB   Disk %d%% used", c, r, t, d))
                }
                if let u = s.uptime { lines.append(String(format: "Mac up %.1f days", Double(u) / 86400)) }
                let ip = shell("ipconfig getifaddr en0 || ipconfig getifaddr en1").1.trimmingCharacters(in: .whitespacesAndNewlines)
                lines += ["", "This Mac:  http://127.0.0.1:8800",
                          "Home network:  http://\(ip.isEmpty ? "(no Wi-Fi)" : ip):8800",
                          "Home network (by name):  http://Norms-MacBook-Air.local:8800",
                          "Tailscale:  http://norms-macbook-air.tail0fd6df.ts.net:8800"]
            }
            let a = NSAlert()
            a.messageText = s.up ? "Construct is running" : "Construct is stopped"
            a.informativeText = lines.joined(separator: "\n")
            a.addButton(withTitle: "OK")
            if s.up { a.addButton(withTitle: "Open Construct") }
            NSApp.activate(ignoringOtherApps: true)
            if a.runModal() == .alertSecondButtonReturn { self.openIt() }
        }
    }

    func alert(_ title: String, _ text: String) {
        let a = NSAlert(); a.messageText = title; a.informativeText = text; a.alertStyle = .warning
        NSApp.activate(ignoringOtherApps: true); a.runModal()
    }
}

let app = NSApplication.shared
let bar = Bar()
app.delegate = bar
app.setActivationPolicy(.accessory)   // no Dock icon: the bar is the app
app.run()
