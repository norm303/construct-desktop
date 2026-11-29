// Copies the shared web UI (../static) into the app, so desktop and Mac browser stay in step.
// Layout matches the server's: ui/index.html loads ui/static/*.
const fs = require("fs");
const path = require("path");
const src = path.join(__dirname, "..", "..", "static");
const dst = path.join(__dirname, "..", "ui");
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, path.join(dst, "static"), { recursive: true });
fs.renameSync(path.join(dst, "static", "index.html"), path.join(dst, "index.html"));
console.log("UI copied to", dst);
