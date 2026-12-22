#!/bin/bash
#
# 重新生成菜单栏程序的签名证书。平时用不到：证书已经在 signing/ateam.p12，换电脑用 import-cert.sh 导入。
# 只有口令丢了或泄露了才重新生成，所有人升级后要重新授权一次「辅助功能」。先删掉 signing/ 和 ~/.config/ateam-signing 再运行。
#
# 为什么要固定的证书：macOS 的「辅助功能」等授权认的是程序的签名。ad-hoc 签名每次构建都不同，升级后授权就失效；
# 一直用同一张证书签名，授权在升级后仍然有效。同事的电脑不需要安装证书。

set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="${ATEAM_SIGNING_DIR:-$HOME/.config/ateam-signing}"
for d in "$HERE/signing" "$DIR"; do
    [ ! -e "$d" ] || { echo "已经有签名证书了：${d}。重新生成会让所有人的授权失效，所以不覆盖。" >&2; exit 1; }
done
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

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
# p12 会放进公开仓库，全靠口令保护：必须是随机长口令，不能换成自己起的
/usr/bin/openssl rand -hex 24 | tr -d '\n' > "$TMP/password"
mkdir -m 755 "$HERE/signing"
/usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -name "ateam menubar signing" \
    -passout "file:$TMP/password" -out "$HERE/signing/ateam.p12"
/usr/bin/openssl x509 -in "$TMP/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' > "$HERE/signing/fingerprint"
chmod 644 "$HERE/signing/"*

ATEAM_SIGNING_PASSWORD="$(cat "$TMP/password")" bash "$HERE/import-cert.sh"
echo "把 ${DIR}/password 里的口令存进密码管理器（不要提交），再提交 agent-installer/mac/signing/。"
