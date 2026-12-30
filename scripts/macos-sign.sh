#!/bin/sh
# Ad-hoc sign the DMG artifacts, which the Tauri bundler leaves unsigned.
#
# `bundle.macOS.signingIdentity` ("-") in tauri.conf.json makes Tauri ad-hoc
# sign clitab.app while bundling, so the app inside a DMG is signed too:
# macOS 14+ Gatekeeper rejects completely unsigned apps even when they never
# crossed the network (locally built copies carry com.apple.provenance, and
# launching one prompts "must be moved to the trash"). Re-signing an app here
# would drop the hardened-runtime flag Tauri sets, so only .dmg files are
# touched.
#
# Distributing the app (downloaded DMG => com.apple.quarantine on the other
# machine) still requires a Developer ID signature plus notarization; when a
# certificate exists, put it in `signingIdentity`, set the notarization
# environment variables Tauri reads, and drop this script.
set -eu

signed=0
# Per-target bundle dirs as well as the host-arch default, so a multi-arch
# release build (tauri build --target <triple>) gets every artifact signed.
for bundle_dir in "src-tauri/target/release/bundle" src-tauri/target/*/release/bundle; do
    [ -d "$bundle_dir" ] || continue
    for artifact in "$bundle_dir"/dmg/*.dmg; do
        [ -e "$artifact" ] || continue
        codesign --force --sign - "$artifact"
        codesign --verify --verbose=2 "$artifact" 2>&1 | sed -n '1p'
        signed=$((signed + 1))
    done
done

if [ "$signed" -eq 0 ]; then
    echo "no dmg artifacts found under src-tauri/target (run a package:dmg:* script first)" >&2
    exit 1
fi
echo "ad-hoc signed $signed artifact(s)"
