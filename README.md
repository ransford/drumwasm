# Drum Rhythm Tutor

A fully client-side, offline-capable browser app for practicing drum timing against a metronome.

The app listens via the microphone, draws a live scrolling spectrogram, plays a steady metronome click at the chosen tempo (60–180 BPM), detects each drum hit, and reports how far each hit is from the nearest click in milliseconds.

The spectrogram FFT and onset detection are written in Rust and compiled to WebAssembly. The rest is plain HTML/JS.

## Prerequisites

- Rust + cargo (`rustup` recommended)
- The `wasm32-unknown-unknown` target: `rustup target add wasm32-unknown-unknown`
- `wasm-pack`: `cargo install wasm-pack`
- A static HTTP server (Python's built-in `http.server` works)

## Build

```sh
./build.sh
```

This runs `wasm-pack build wasm --target web --out-dir ../pkg --release` and produces `pkg/` containing the compiled `.wasm` plus its JS bindings.

## Run

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>. The page will not work over `file://` because WebAssembly + AudioWorklet require a real origin.

## Use

1. Set the tempo with the slider (60–180 BPM).
2. Click **Go** and grant microphone permission.
3. Play your drum. **Use headphones** — otherwise the metronome leaks through the speakers and the mic registers it as a hit.
4. The scrolling spectrogram shows the mic input. Vertical white lines mark click times. Detected hits appear as triangles with their millisecond offset to the nearest click. The stats panel below shows mean offset, standard deviation, and a list of recent hits.
5. Click **Stop** to end the session.

## Notes

- Echo cancellation, AGC, and noise suppression are explicitly disabled on the mic stream so the raw signal can be used for accurate onset timing.
- Onset detection is a simple energy-based peak picker with an adaptive threshold (running median × 3) and parabolic interpolation for sub-frame timing accuracy.
- Click suppression near scheduled metronome clicks is disabled by default (`CLICK_SUPPRESS_MS = 0` in `app.js`); enable it if you must use speakers.
