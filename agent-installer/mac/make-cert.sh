#!/bin/bash
#
# 生成给菜单栏程序签名用的自签名证书，只需运行一次（换电脑打包时把整个目录拷过去，不要重新生成）。
#
# 为什么要它：macOS 的「辅助功能」等授权认的是程序的签名。ad-hoc 签名每次构建都不同，升级后授权就失效；
# 一直用同一张证书签名，授权在升级后仍然有效。同事的电脑不需要安装证书。
#
# 放在 ~/.config/ateam-signing（仅本人可读，不入库）：单独的钥匙串、它的口令、证书备份 ateam.p12。
# 不改登录钥匙串，也不把证书设为受信任。丢了只能重新生成，所有人要重新授权一次。

set -euo pipefail
umask 077

DIR="${ATEAM_SIGNING_DIR:-$HOME/.config/ateam-signing}"
[ ! -e "$DIR" ] || { echo "已经有签名证书了：${DIR}。重新生成会让所有人的授权失效，所以不覆盖。" >&2; exit 1; }
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/out"

cat > "$TMP/cert.cnf" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = ateam menubar signing
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
# 用系统自带的 openssl：Homebrew 新版导出的 p12 格式，security 不认识
/usr/bin/openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 7300 -config "$TMP/cert.cnf" \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" 2>/dev/null
/usr/bin/openssl rand -hex 24 | tr -d '\n' > "$TMP/out/password"
/usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -name "ateam menubar signing" \
    -passout "file:$TMP/out/password" -out "$TMP/out/ateam.p12"
/usr/bin/openssl x509 -in "$TMP/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' > "$TMP/out/fingerprint"

KC="$TMP/out/ateam.keychain-db"
PW="$(cat "$TMP/out/password")"
security create-keychain -p "$PW" "$KC"
security set-keychain-settings "$KC"
security unlock-keychain -p "$PW" "$KC"
security import "$TMP/out/ateam.p12" -k "$KC" -P "$PW" -T /usr/bin/codesign >/dev/null
# 允许 codesign 直接用这把钥匙，打包时不弹窗
security set-key-partition-list -S apple-tool:,apple: -s -k "$PW" "$KC" >/dev/null 2>&1

mkdir -p "$(dirname "$DIR")"
mv "$TMP/out" "$DIR"
echo "签名证书已生成：${DIR}（指纹 $(cat "$DIR/fingerprint")）。请备份整个目录，不要发给别人。"
