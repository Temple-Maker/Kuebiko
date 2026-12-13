#!/usr/bin/env bash
# Download on the host. The guest needs no access to GitHub.
set -eo pipefail
case "$(uname -m)" in
  arm64|aarch64) arch=arm64; digest=bf91a86b4bedb00f492c591de1689a532233e873aa932bf23af22210f27d4dd4 ;;
  x86_64) arch=amd64; digest=d171838a41c34c95bfe1041e6ad28c19041800e7ca33b49399b4f6ca3cb0e32e ;;
  *) exit 2 ;;
esac
archive="notte-cli_0.0.96_linux_${arch}.tar.gz"
curl -fsSL --max-time 60 "https://github.com/nottelabs/notte-cli/releases/download/v0.0.96/$archive" -o "$1/$archive"
(cd "$1"; echo "$digest  $archive" | shasum -a 256 -c -; tar -xzf "$archive" notte; rm "$archive")
