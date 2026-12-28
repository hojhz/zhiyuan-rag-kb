#!/bin/sh
# luci-app-ragkb installer - run this ON THE ROUTER after copying the folder.
#
#   sh install.sh            install / upgrade, enable autostart (service not started yet)
#   sh install.sh --start    install and start the service immediately
#
# The existing /etc/config/ragkb is kept on upgrade.  The knowledge-base data
# directory (default /mnt/sda1/rag-kb-data) is never touched by this script.

set -e

SRC="$(cd "$(dirname "$0")" && pwd)"
START_AFTER=0
[ "$1" = "--start" ] && START_AFTER=1

echo "[ragkb] Installing luci-app-ragkb from $SRC"

# Stop an existing instance before replacing its init script.
if [ -x /etc/init.d/ragkb ]; then
	/etc/init.d/ragkb stop >/dev/null 2>&1 || true
fi

mkdir -p /etc/config /etc/init.d /usr/libexec/rpcd /usr/libexec \
	/usr/share/luci/menu.d /usr/share/rpcd/acl.d \
	/www/luci-static/resources/view/ragkb

# Keep the existing UCI configuration on upgrade.
if [ -f /etc/config/ragkb ]; then
	echo "[ragkb] Keeping existing /etc/config/ragkb"
else
	cp "$SRC/root/etc/config/ragkb" /etc/config/ragkb
fi

cp "$SRC/root/etc/init.d/ragkb" /etc/init.d/ragkb
cp "$SRC/root/usr/libexec/ragkb-ctl.py" /usr/libexec/ragkb-ctl.py
cp "$SRC/root/usr/libexec/rpcd/ragkb" /usr/libexec/rpcd/ragkb
cp "$SRC/root/usr/share/luci/menu.d/luci-app-ragkb.json" /usr/share/luci/menu.d/luci-app-ragkb.json
cp "$SRC/root/usr/share/rpcd/acl.d/luci-app-ragkb.json" /usr/share/rpcd/acl.d/luci-app-ragkb.json
cp "$SRC/htdocs/luci-static/resources/view/ragkb/main.js" /www/luci-static/resources/view/ragkb/main.js

# Older versions shipped a separate main.css; styles are now embedded in main.js.
rm -f /www/luci-static/resources/view/ragkb/main.css

# Guard against CRLF line endings introduced while transferring from Windows.
for f in /etc/init.d/ragkb /usr/libexec/ragkb-ctl.py /usr/libexec/rpcd/ragkb; do
	sed -i 's/\r$//' "$f"
done

chmod 0755 /etc/init.d/ragkb /usr/libexec/rpcd/ragkb /usr/libexec/ragkb-ctl.py
chmod 0644 /etc/config/ragkb \
	/usr/share/luci/menu.d/luci-app-ragkb.json \
	/usr/share/rpcd/acl.d/luci-app-ragkb.json \
	/www/luci-static/resources/view/ragkb/main.js

# Enable autostart by default (without starting yet, unless --start is given).
/etc/init.d/ragkb enable >/dev/null 2>&1 || true

# Reload rpcd and the web server, then drop LuCI caches so the menu appears.
[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload || true
[ -x /etc/init.d/uhttpd ] && /etc/init.d/uhttpd reload || true
rm -rf /tmp/luci-indexcache /tmp/luci-indexcache.* /tmp/luci-modulecache

if [ "$START_AFTER" = "1" ]; then
	/etc/init.d/ragkb restart || true
fi

echo "[ragkb] Installed."
echo "[ragkb] Open LuCI -> 服务 -> 知渊知识库 (refresh the page with Ctrl+F5 if needed)."
echo "[ragkb] Check the paths / Python / port in 基本设置 and click 保存并应用; the service starts automatically."
echo "[ragkb] UCI config: /etc/config/ragkb"
