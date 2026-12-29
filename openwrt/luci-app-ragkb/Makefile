# SPDX-License-Identifier: MIT
#
# luci-app-ragkb - OpenWrt package definition.
#
# Building the ipk is OPTIONAL; for a single router simply copy the folder and
# run install.sh (see README.md).  To build a package with the OpenWrt SDK:
#
#   cp -r luci-app-ragkb <sdk>/package/
#   cd <sdk> && make package/luci-app-ragkb/compile V=s
#
# The resulting ipk is in <sdk>/bin/packages/<arch>/base/ (or luci/).

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-ragkb
PKG_VERSION:=1.0.2
PKG_RELEASE:=1

PKG_LICENSE:=MIT

LUCI_TITLE:=LuCI page for the Zhiyuan RAG knowledge base
LUCI_DESCRIPTION:=Manage the Zhiyuan RAG knowledge base service (start/stop, UCI config, model settings, logs) from LuCI.
LUCI_DEPENDS:=+python3 +ca-bundle
LUCI_PKGARCH:=all

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
