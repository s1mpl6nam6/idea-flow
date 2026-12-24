#!/bin/sh
# Builds Bluetree and puts it in the Applications folder, in place of the version that is there. Your maps are kept apart
# from the app, in ~/Library/Application Support/Bluetree, and are not touched.
set -e
cd "$(dirname "$0")/crates/desktop"
cargo tauri --version >/dev/null 2>&1 || { echo "First install Tauri's build tool: cargo install tauri-cli --version '^2' --locked"; exit 1; }
cargo tauri build --bundles app
if ps -axo command | grep -q '^/Applications/Bluetree\.app/'; then echo "Quit Bluetree first, then run this again."; exit 1; fi
rm -rf /Applications/Bluetree.app
ditto ../../target/release/bundle/macos/Bluetree.app /Applications/Bluetree.app
echo "Installed. Open it with: open -a Bluetree"
