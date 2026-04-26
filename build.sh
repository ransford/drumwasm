#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
wasm-pack build wasm --target web --out-dir ../pkg --release
