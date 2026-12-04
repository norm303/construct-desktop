#!/bin/zsh
# Builds "Construct Toolbar.app" (the ◆ menu bar icon) into toolbar/dist/.
#   toolbar/build.sh            build only
#   toolbar/build.sh install    build, copy to /Applications and the Desktop, open at login
#   toolbar/build.sh nologin    stop opening the toolbar at login
set -e
cd "$(dirname "$0")"
LOGIN=~/Library/LaunchAgents/local.construct.toolbar.plist
if [ "$1" = nologin ]; then
  launchctl bootout gui/$(id -u)/local.construct.toolbar 2>/dev/null || true
  rm -f $LOGIN; echo "The toolbar no longer opens at login."; exit 0
fi
APP="dist/Construct Toolbar.app"
rm -rf dist && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -o "$APP/Contents/MacOS/ConstructToolbar" main.swift -framework AppKit
/opt/anaconda3/bin/python3 ../branding/logo.py >/dev/null      # Construct's icon, every size
/opt/anaconda3/bin/python3 - <<'PY'
import sys; sys.path.insert(0, "../shortcuts")
from PIL import Image
from build import make_icns
make_icns(Image.open("../branding/out/icon-1024.png"), "dist/Construct Toolbar.app/Contents/Resources/AppIcon.icns")
PY
cp ../branding/out/menubar.png ../branding/out/menubar@2x.png "$APP/Contents/Resources/"
cat > "$APP/Contents/Info.plist" <<'PL'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Construct Toolbar</string>
  <key>CFBundleDisplayName</key><string>Construct Toolbar</string>
  <key>CFBundleIdentifier</key><string>local.construct.toolbar</string>
  <key>CFBundleExecutable</key><string>ConstructToolbar</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PL
codesign --force --deep -s - "$APP"
echo "built $APP"
if [ "$1" = install ]; then
  pkill -x ConstructToolbar || true
  rm -rf "/Applications/Construct Toolbar.app" ~/Desktop/"Construct Toolbar.app"
  cp -R "$APP" /Applications/ && cp -R "$APP" ~/Desktop/
  echo "installed in /Applications and on the Desktop"
  # Open it once at each login (not kept alive, so "Hide this icon" lasts for the session).
  launchctl bootout gui/$(id -u)/local.construct.toolbar 2>/dev/null || true
  /usr/bin/python3 -c 'import plistlib,sys; plistlib.dump({"Label":"local.construct.toolbar","ProgramArguments":["/usr/bin/open","-a","/Applications/Construct Toolbar.app"],"RunAtLoad":True}, open(sys.argv[1],"wb"))' $LOGIN
  launchctl bootstrap gui/$(id -u) $LOGIN
  echo "opens at login"
fi
