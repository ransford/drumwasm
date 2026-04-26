// Forwards each 128-sample mic frame plus its audio-clock start time to the
// main thread, where the WASM analyzer runs.
class FrameForwarder extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel) return true;
    const samples = new Float32Array(channel);
    this.port.postMessage({ samples, time: currentTime }, [samples.buffer]);
    return true;
  }
}

registerProcessor('frame-forwarder', FrameForwarder);
