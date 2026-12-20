#!/system/bin/sh

MODDIR=${0%/*}
CONFIG=/data/vendor/thermal/config

i=0
while [ "$(getprop sys.boot_completed)" != "1" ]; do
    i=$((i+1))
    [ $i -gt 300 ] && exit 0
    sleep 1
done
sleep 15

[ -d "$CONFIG" ] || exit 0

MODE=$("$MODDIR/eclipse" current 2>/dev/null | tr -d '[:space:]')
case "$MODE" in
    cool|pro|extreme|danger) ;;
    *) exit 0 ;;
esac

need=0
[ -f "$CONFIG/thermal-normal.conf" ] || need=1
cnt=$(find "$CONFIG" -maxdepth 1 -name '*.conf' 2>/dev/null | wc -l)
[ "$cnt" -lt 10 ] && need=1
[ "$need" -eq 0 ] && exit 0

chattr -i /data/vendor/thermal "$CONFIG" "$CONFIG"/* 2>/dev/null
"$MODDIR/eclipse" apply "$MODE" >/dev/null 2>&1
