#!/bin/zsh
# Lets the GPU use up to 13 GB of the 16 GB (macOS allows ~10.7 GB by default), so
# gpt-oss:20b fits entirely on the GPU. `sudo sysctl` alone resets at every restart; this
# installs a small system service that sets it again at each boot.
#   sudo ./gpu-limit.sh          set it now and at every boot
#   sudo ./gpu-limit.sh off      go back to the macOS default
set -e
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo $0 $*"; exit 1; }
PL=/Library/LaunchDaemons/local.construct.gpu-limit.plist
MB=13312
if [ "$1" = off ]; then
  launchctl bootout system/local.construct.gpu-limit 2>/dev/null || true
  rm -f $PL; sysctl iogpu.wired_limit_mb=0
  echo "Back to the macOS default (takes full effect after a restart)."; exit 0
fi
cat > $PL <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.construct.gpu-limit</string>
  <key>ProgramArguments</key><array><string>/usr/sbin/sysctl</string><string>iogpu.wired_limit_mb=$MB</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST
chown root:wheel $PL; chmod 644 $PL
launchctl bootout system/local.construct.gpu-limit 2>/dev/null || true
launchctl bootstrap system $PL
sysctl iogpu.wired_limit_mb=$MB
echo "Done: the GPU limit is $MB MB now and after every restart."
