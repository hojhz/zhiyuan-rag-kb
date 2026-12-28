#!/bin/sh
# luci-app-ragkb uninstaller - run this ON THE ROUTER.
# Stops and disables the service, removes the LuCI app files.
# Keeps /etc/config/ragkb and the knowledge-base data directory on purpose;
# remove them manually if you no longer need them.

set -e

[ -x /etc/init.d/ragkb ] && /etc/init.d/ragkb stop >/dev/null 2>&1 || true
[ -x /etc/init.d/ragkb ] && /etc/init.d/ragkb disable >/dev/null 2>&1 || true

rm -f /etc/init.d/ragkb \
	/usr/libexec/rpcd/ragkb \
	/usr/libexec/ragkb-ctl.py \
	/usr/share/luci/menu.d/luci-app-ragkb.json \
	/usr/share/rpcd/acl.d/luci-app-ragkb.json \
	/www/luci-static/resources/view/ragkb/main.js \
	/www/luci-static/resources/view/ragkb/main.css
rmdir /www/luci-static/resources/view/ragkb 2>/dev/null || true

[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload || true
[ -x /etc/init.d/uhttpd ] && /etc/init.d/uhttpd reload || true
rm -rf /tmp/luci-indexcache /tmp/luci-indexcache.* /tmp/luci-modulecache

echo "[ragkb] Uninstalled. Kept /etc/config/ragkb and the knowledge-base data directory."
echo "[ragkb] Refresh LuCI with Ctrl+F5."
