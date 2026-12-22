#!/bin/bash
#
# 换电脑打包时运行一次：把仓库里加密的签名证书（signing/ateam.p12）导入本机。需要证书口令，在密码管理器里。
# 用法：bash agent-installer/mac/import-cert.sh
#
# 导入到 ~/.config/ateam-signing（仅本人可读）里单独的钥匙串，build.sh 从那里取。不改登录钥匙串，不把证书设为受信任。
# 口令不进仓库：仓库是公开的，有口令就能冒充 ateam，用上用户给 ateam 的「辅助功能」授权。

set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="${ATEAM_SIGNING_DIR:-$HOME/.config/ateam-signing}"
[ ! -e "$DIR" ] || { echo "本机已经有签名证书了：${DIR}，不需要导入。" >&2; exit 1; }

# make-cert.sh 用环境变量传口令；平时手动输入
PW="${ATEAM_SIGNING_PASSWORD:-}"
if [ -z "$PW" ]; then read -r -s -p "证书口令（输入时不显示）：" PW; echo; fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/out"
cp "$HERE/signing/fingerprint" "$TMP/out/"
printf '%s' "$PW" > "$TMP/out/password"

GOT="$(/usr/bin/openssl pkcs12 -in "$HERE/signing/ateam.p12" -passin "file:$TMP/out/password" -nokeys 2>/dev/null \
    | /usr/bin/openssl x509 -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g')" || true
[ -n "$GOT" ] || { echo "口令不对，没有导入。" >&2; exit 1; }
[ "$GOT" = "$(cat "$TMP/out/fingerprint")" ] || { echo "证书和 signing/fingerprint 不一致，没有导入。" >&2; exit 1; }

KC="$TMP/out/ateam.keychain-db"
security create-keychain -p "$PW" "$KC"
security set-keychain-settings "$KC"
security unlock-keychain -p "$PW" "$KC"
security import "$HERE/signing/ateam.p12" -k "$KC" -P "$PW" -T /usr/bin/codesign >/dev/null
# 允许 codesign 直接用这把钥匙，打包时不弹窗
security set-key-partition-list -S apple-tool:,apple: -s -k "$PW" "$KC" >/dev/null 2>&1

mkdir -p "$(dirname "$DIR")"
mv "$TMP/out" "$DIR"
echo "签名证书已导入：${DIR}（指纹 ${GOT}）。"
