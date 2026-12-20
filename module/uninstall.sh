#!/system/bin/sh

CONFIG=/data/vendor/thermal/config

chattr -i /data/vendor/thermal "$CONFIG" "$CONFIG"/* 2>/dev/null
rm -rf "$CONFIG"/* 2>/dev/null
rm -f "$CONFIG/files.ini" 2>/dev/null
rm -rf /data/local/tmp/.ecl_webui 2>/dev/null
