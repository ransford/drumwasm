use rustfft::{num_complex::Complex, Fft, FftPlanner};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

const WINDOW: usize = 512;
const HOP: usize = 128;
const ENERGY_HISTORY: usize = 41;
const NUM_OUTPUT_BINS: usize = 256;
const ONSET_FACTOR: f32 = 3.0;
const ABS_FLOOR: f32 = 1e-5;

#[wasm_bindgen]
pub struct AnalysisResult {
    pub onset_detected: bool,
    pub onset_samples_ago: f32,
    pixel_column: Vec<u8>,
}

#[wasm_bindgen]
impl AnalysisResult {
    pub fn pixel_column(&self) -> Vec<u8> {
        self.pixel_column.clone()
    }
}

#[wasm_bindgen]
pub struct Analyzer {
    sample_rate: f32,
    ring: Vec<f32>,
    ring_pos: usize,
    fft: Arc<dyn Fft<f32>>,
    fft_buf: Vec<Complex<f32>>,
    window_fn: Vec<f32>,
    energy_hist: Vec<f32>,
    energy_hist_pos: usize,
    e_prev2: f32,
    e_prev1: f32,
    pixel_lut: Vec<[u8; 4]>,
    bin_map: Vec<usize>,
}

#[wasm_bindgen]
impl Analyzer {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32) -> Analyzer {
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(WINDOW);
        let window_fn: Vec<f32> = (0..WINDOW)
            .map(|n| {
                let x = std::f32::consts::PI * 2.0 * (n as f32) / (WINDOW as f32 - 1.0);
                0.5 - 0.5 * x.cos()
            })
            .collect();
        let max_bin = WINDOW / 2;
        // Log-spaced bin map: row 0 = top (high freq), row N-1 = bottom (low freq).
        let log_min = 1.0_f32.ln();
        let log_max = (max_bin as f32).ln();
        let bin_map: Vec<usize> = (0..NUM_OUTPUT_BINS)
            .map(|row| {
                let frac = 1.0 - (row as f32 / (NUM_OUTPUT_BINS as f32 - 1.0));
                let log_bin = log_min + (log_max - log_min) * frac;
                (log_bin.exp() as usize).clamp(1, max_bin - 1)
            })
            .collect();
        Analyzer {
            sample_rate,
            ring: vec![0.0; WINDOW],
            ring_pos: 0,
            fft,
            fft_buf: vec![Complex { re: 0.0, im: 0.0 }; WINDOW],
            window_fn,
            energy_hist: vec![0.0; ENERGY_HISTORY],
            energy_hist_pos: 0,
            e_prev2: 0.0,
            e_prev1: 0.0,
            pixel_lut: build_viridis_lut(),
            bin_map,
        }
    }

    pub fn process_frame(&mut self, samples: &[f32]) -> AnalysisResult {
        for &s in samples {
            self.ring[self.ring_pos] = s;
            self.ring_pos = (self.ring_pos + 1) % WINDOW;
        }

        let n = samples.len().max(1) as f32;
        let energy: f32 = samples.iter().map(|&s| s * s).sum::<f32>() / n;

        // Onset detection: 3-frame parabolic peak picker on energy.
        // e_prev1 is the middle frame; if it's a local max above the adaptive
        // threshold we report an onset on this call (1-frame latency).
        let threshold = adaptive_threshold(&self.energy_hist) * ONSET_FACTOR;
        let mut onset_detected = false;
        let mut onset_samples_ago = 0.0_f32;
        if self.e_prev1 > threshold
            && self.e_prev1 > ABS_FLOOR
            && self.e_prev1 > self.e_prev2
            && self.e_prev1 > energy
        {
            let denom = self.e_prev2 - 2.0 * self.e_prev1 + energy;
            let delta = if denom.abs() > 1e-12 {
                (0.5 * (self.e_prev2 - energy) / denom).clamp(-0.5, 0.5)
            } else {
                0.0
            };
            // e_prev1's frame midpoint is 1.5 * HOP samples before the start of
            // the current frame. The parabolic peak shifts that by delta hops.
            onset_samples_ago = HOP as f32 * (1.5 - delta);
            onset_detected = true;
        }

        self.energy_hist[self.energy_hist_pos] = energy;
        self.energy_hist_pos = (self.energy_hist_pos + 1) % ENERGY_HISTORY;
        self.e_prev2 = self.e_prev1;
        self.e_prev1 = energy;

        // FFT of the most recent WINDOW samples (windowed).
        for i in 0..WINDOW {
            let idx = (self.ring_pos + i) % WINDOW;
            self.fft_buf[i] = Complex {
                re: self.ring[idx] * self.window_fn[i],
                im: 0.0,
            };
        }
        self.fft.process(&mut self.fft_buf);

        let mut pixel_column = vec![0u8; NUM_OUTPUT_BINS * 4];
        for (row, &bin) in self.bin_map.iter().enumerate() {
            let c = &self.fft_buf[bin];
            let mag = (c.re * c.re + c.im * c.im).sqrt();
            let db = 20.0 * (mag + 1e-9).log10();
            let v = ((db + 80.0) / 80.0).clamp(0.0, 1.0);
            let lut_idx = (v * 255.0) as usize;
            let rgba = self.pixel_lut[lut_idx];
            let off = row * 4;
            pixel_column[off] = rgba[0];
            pixel_column[off + 1] = rgba[1];
            pixel_column[off + 2] = rgba[2];
            pixel_column[off + 3] = rgba[3];
        }

        AnalysisResult {
            onset_detected,
            onset_samples_ago,
            pixel_column,
        }
    }

    #[wasm_bindgen(getter)]
    pub fn output_bins(&self) -> usize {
        NUM_OUTPUT_BINS
    }

    #[wasm_bindgen(getter)]
    pub fn hop(&self) -> usize {
        HOP
    }

    #[wasm_bindgen(getter)]
    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }
}

fn adaptive_threshold(history: &[f32]) -> f32 {
    let mut sorted: Vec<f32> = history.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    sorted[sorted.len() / 2]
}

fn build_viridis_lut() -> Vec<[u8; 4]> {
    let anchors: [(f32, [u8; 3]); 5] = [
        (0.00, [68, 1, 84]),
        (0.25, [59, 82, 139]),
        (0.50, [33, 145, 140]),
        (0.75, [94, 201, 98]),
        (1.00, [253, 231, 37]),
    ];
    (0..256)
        .map(|i| {
            let t = i as f32 / 255.0;
            let mut a = 0;
            while a + 1 < anchors.len() - 1 && anchors[a + 1].0 < t {
                a += 1;
            }
            let b = a + 1;
            let (ta, ca) = anchors[a];
            let (tb, cb) = anchors[b];
            let span = (tb - ta).max(1e-6);
            let f = ((t - ta) / span).clamp(0.0, 1.0);
            [
                (ca[0] as f32 * (1.0 - f) + cb[0] as f32 * f) as u8,
                (ca[1] as f32 * (1.0 - f) + cb[1] as f32 * f) as u8,
                (ca[2] as f32 * (1.0 - f) + cb[2] as f32 * f) as u8,
                255,
            ]
        })
        .collect()
}
