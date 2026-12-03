// Construct Toolbar: a diamond icon in the Mac's menu bar. Its menu shows whether Construct
// is up and opens, starts, stops and restarts it, and shows its status.
// Built by toolbar/build.sh.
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

// ---------------------------------------------------------------- menu bar icon
// A diamond like Construct's logo: filled when running, outlined when stopped, half when
// busy or when the models are down. Template image, so it follows light/dark menu bars.
func diamond(_ style: String) -> NSImage {
    let img = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { r in
        let p = NSBezierPath()
        p.move(to: NSPoint(x: 9, y: 16)); p.line(to: NSPoint(x: 16, y: 9))
        p.line(to: NSPoint(x: 9, y: 2)); p.line(to: NSPoint(x: 2, y: 9)); p.close()
        NSColor.black.set()
        switch style {
        case "on": p.fill()
        case "half":
            p.lineWidth = 1.6; p.stroke()
            let lower = NSBezierPath()
            lower.move(to: NSPoint(x: 2, y: 9)); lower.line(to: NSPoint(x: 16, y: 9))
            lower.line(to: NSPoint(x: 9, y: 2)); lower.close(); lower.fill()
        default: p.lineWidth = 1.6; p.stroke()
        }
        return true
    }
    img.isTemplate = true
    return img
}

// ---------------------------------------------------------------- the menu
final class Bar: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    let header = NSMenuItem(title: "Construct", action: nil, keyEquivalent: "")
    let detail = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    var items: [String: NSMenuItem] = [:]
    var status = Status()
    var busy = false

    func applicationDidFinishLaunching(_ n: Notification) {
        menu.delegate = self
        menu.autoenablesItems = false
        header.isEnabled = false; detail.isEnabled = false; detail.isHidden = true
        menu.addItem(header); menu.addItem(detail); menu.addItem(.separator())
        let entries: [(String, String, String, String, Selector)] = [
            ("open", "Open Construct", "bubble.left.fill", "o", #selector(openIt)),
            ("start", "Start", "play.fill", "", #selector(start)),
            ("stop", "Stop…", "stop.fill", "", #selector(stop)),
            ("restart", "Restart", "arrow.clockwise", "r", #selector(restart)),
            ("status", "Status…", "chart.bar.fill", "i", #selector(showStatus)),
        ]
        for (key, title, symbol, keyEq, sel) in entries {
            let m = NSMenuItem(title: title, action: sel, keyEquivalent: keyEq)
            m.target = self
            m.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
            items[key] = m; menu.addItem(m)
        }
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Hide this icon (Construct keeps running)",
                              action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(quit)
        item.menu = menu
        item.button?.image = diamond("off")
        item.button?.toolTip = "Construct"

        refresh()
        if ProcessInfo.processInfo.environment["CONSTRUCT_TOOLBAR_TEST"] == "restart" {   // self-test
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.restart() }
        }
        if let snap = ProcessInfo.processInfo.environment["CONSTRUCT_TOOLBAR_SNAPSHOT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                for (i, st) in ["on", "half", "off"].enumerated() {
                    let im = diamond(st)
                    if let tiff = im.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                       let png = rep.representation(using: .png, properties: [:]) {
                        try? png.write(to: URL(fileURLWithPath: snap + "-\(i)-\(st).png"))
                    }
                }
                print("menu:", self.menu.items.map { $0.isSeparatorItem ? "---" : $0.title }); fflush(stdout)
            }
        }
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.refresh() }
    }

    // Fresh numbers each time the menu opens.
    func menuWillOpen(_ m: NSMenu) { refresh() }

    // ------------------------------------------------------------ status
    func refresh() {
        fetchStatus { [weak self] s in
            guard let self else { return }
            self.status = s
            self.paint()
        }
    }

    func dot(_ c: NSColor, _ text: String) -> NSAttributedString {
        let a = NSMutableAttributedString(string: "● ", attributes: [.foregroundColor: c])
        a.append(NSAttributedString(string: text, attributes: [.font: NSFont.menuFont(ofSize: 13).bold,
                                                               .foregroundColor: NSColor.labelColor]))
        return a
    }

    func paint(_ working: String? = nil) {
        let color: NSColor, text: String, icon: String
        if let working { color = .systemYellow; text = working; icon = "half" }
        else if status.up && status.ollama { color = .systemGreen; text = "Construct is running"; icon = "on" }
        else if status.up { color = .systemOrange; text = "Construct is up, models are down"; icon = "half" }
        else { color = .systemRed; text = "Construct is stopped"; icon = "off" }
        item.button?.image = diamond(icon)
        header.attributedTitle = dot(color, text)
        var lines: [String] = []
        if status.up, let c = status.cpu, let r = status.ram { lines.append(String(format: "CPU %.0f%%  ·  Memory %d%%", c, r)) }
        if status.up { lines.append("Loaded: " + (status.loaded.isEmpty ? "no models" : status.loaded.joined(separator: ", "))) }
        detail.isHidden = lines.isEmpty
        detail.attributedTitle = NSAttributedString(string: lines.joined(separator: "\n"), attributes: [
            .font: NSFont.menuFont(ofSize: 12), .foregroundColor: NSColor.secondaryLabelColor])
        item.button?.toolTip = text
        let idle = working == nil && !busy
        items["open"]?.isEnabled = status.up
        items["start"]?.isEnabled = idle && !status.up
        items["stop"]?.isEnabled = idle && status.up
        items["restart"]?.isEnabled = idle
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
        a.informativeText = "It stays off, even after a restart, until you choose Start in the ◆ menu."
        a.addButton(withTitle: "Stop"); a.addButton(withTitle: "Cancel")
        a.alertStyle = .warning
        NSApp.activate(ignoringOtherApps: true)
        guard a.runModal() == .alertFirstButtonReturn else { return }
        run("Stopping…", "'\(project)/autostart.sh' off", expectUp: false)
    }

    @objc func restart() {
        let cmd = "launchctl kickstart -k gui/$(id -u)/local.construct.ollama && launchctl kickstart -k gui/$(id -u)/local.construct.server"
        run("Restarting…", cmd, expectUp: true) { code, _ in
            if code != 0 { self.alert("Construct isn't set to run in the background", "Choose Start in the ◆ menu first.") }
        }
    }

    @objc func showStatus() {
        fetchStatus { s in
            self.status = s; self.paint()
            var lines: [String] = []
            if !s.up { lines = ["Construct is not running.", "", "Choose Start in the ◆ menu to start it."] }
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
app.setActivationPolicy(.accessory)   // no Dock icon: the menu bar icon is the app
app.run()

extension NSFont { var bold: NSFont { NSFontManager.shared.convert(self, toHaveTrait: .boldFontMask) } }
