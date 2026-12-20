#!/system/bin/sh

MARKET_NAME=$(getprop ro.product.odm.marketname)
DEVICE=$(getprop ro.product.device)
BIN="$MODPATH/eclipse"
CONFIG="/data/vendor/thermal/config"
ERR="/data/local/tmp/.eclipse_install.err"
TPL_TMP="$MODPATH/.tpl_tmp"

fail() {
    rm -rf "$TPL_TMP"
    ui_print "- $1"
    if [ -s "$ERR" ]; then
        ui_print "- 原因:"
        sed -n '1,8p' "$ERR" | while IFS= read -r line; do
            [ -n "$line" ] && ui_print "    $line"
        done
    fi
    rm -f "$ERR"
    abort "- 安装中止"
}

kver=$(uname -r | cut -d- -f1)
kmajor=${kver%%.*}
kminor=${kver#*.}
kminor=${kminor%%.*}
case "$kmajor$kminor" in
    *[!0-9]*|"") abort "- 无法识别内核版本: $(uname -r)" ;;
esac
if [ "$kmajor" -lt 5 ] || { [ "$kmajor" -eq 5 ] && [ "$kminor" -lt 10 ]; }; then
    abort "- 模块不支持 5.10 以下的内核 (当前 $kver)"
fi

if [ ! -d /mi_ext ] && [ ! -d /dev/mi_display ]; then
    abort "- 模块仅支持 小米/红米 设备"
fi

[ -d "$CONFIG" ] || abort "- 未找到 $CONFIG 路径"

chmod 0755 "$BIN" 2>/dev/null
[ -x "$BIN" ] || abort "- 模块内缺少 eclipse 二进制或无执行权限"

THERMAL_DIR=""
for dir in /odm/etc /vendor/etc; do
    [ -f "$dir/thermal-normal.conf" ] && { THERMAL_DIR="$dir"; break; }
done
[ -n "$THERMAL_DIR" ] || abort "- 未找到 thermal-normal.conf"


if ! "$BIN" build "$THERMAL_DIR" "$TPL_TMP" 2>"$ERR"; then
    fail "生成温控模板失败"
fi

for m in cool pro extreme danger; do
    if [ ! -f "$TPL_TMP/$m/thermal-normal.conf" ]; then
        fail "模板不完整: 缺少 $m/thermal-normal.conf"
    fi
done

rm -rf "$MODPATH/$DEVICE"
if ! mv "$TPL_TMP" "$MODPATH/$DEVICE"; then
    fail "模板就位失败"
fi

if ! grep -q "机型：" "$MODPATH/module.prop" 2>/dev/null; then
    sed -i "/^description=/s/\$/[机型：$MARKET_NAME]/" "$MODPATH/module.prop"
fi

# 只认音量键的按下事件; 10 秒无按键返回 2
wait_key() {
    ev=$(timeout 10 getevent -ql 2>/dev/null | grep -m1 -E 'KEY_VOLUME(UP|DOWN)[[:space:]]+DOWN')
    case "$ev" in
        *KEY_VOLUMEUP*)   return 0 ;;
        *KEY_VOLUMEDOWN*) return 1 ;;
    esac
    return 2
}

ui_print "*********************************"
ui_print "-     请选择温控模式"
ui_print ""
ui_print "      音量↑: [夏日限定]│[深度定制]"
ui_print "      音量↓: [极致性能]│[丧心病狂]"
ui_print ""

wait_key
first=$?

if [ $first -eq 2 ]; then
    abort "- 未检测到音量键, 安装中止"
fi

if [ $first -eq 0 ]; then
    ui_print "-     音量↑: [夏日限定]"
    ui_print "-     音量↓: [深度定制]"
else
    ui_print "-     音量↑: [极致性能]"
    ui_print "-     音量↓: [丧心病狂]"
fi

wait_key
second=$?

if [ $second -eq 2 ]; then
    abort "- 未检测到音量键, 安装中止"
fi

if [ $first -eq 0 ]; then
    if [ $second -eq 0 ]; then MODE=cool;   DISPLAY="夏日限定"
    else                      MODE=pro;    DISPLAY="深度定制"; fi
else
    if [ $second -eq 0 ]; then MODE=extreme; DISPLAY="极致性能"
    else                      MODE=danger;  DISPLAY="丧心病狂"; fi
fi

ui_print ""
ui_print "-     已选择 [$DISPLAY]"
ui_print "*********************************"

if ! "$BIN" apply "$MODE" >"$ERR" 2>&1; then
    "$BIN" apply official >/dev/null 2>&1
    fail "应用初始模式失败 (已回退官方温控, 可在 WebUI 中重试)"
fi

rm -f "$ERR"
ui_print "- 模块已安装, 请重启设备"
