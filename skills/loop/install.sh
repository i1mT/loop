#!/bin/sh
# 安装 Loop skill。用法：sh install.sh https://loop.example.com
set -eu
BASE="${1:?用法: install.sh https://你的网关地址}"
BASE="${BASE%/}"
DEST="${LOOP_SKILL_DIR:-$HOME/.agents/skills/loop}"
mkdir -p "$DEST/scripts"
curl -fsSL "$BASE/skills/loop/SKILL.md" -o "$DEST/SKILL.md"
curl -fsSL "$BASE/skills/loop/scripts/loop.mjs" -o "$DEST/scripts/loop.mjs"
chmod +x "$DEST/scripts/loop.mjs"
printf '已安装到 %s\n' "$DEST"
