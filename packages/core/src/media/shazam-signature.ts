/**
 * Shazam audio fingerprinting in plain TypeScript (no WASM, no Node APIs), so it also runs on
 * React Native's Hermes engine. It is a port of SongRec's signature generator, the algorithm the
 * desktop app runs through `shazamio-core` (WASM). Only the fingerprint leaves the device.
 *
 * Input is 16 kHz mono signed 16-bit PCM. Import from `@grabbit/core/media/shazam-signature`.
 */

const SAMPLE_RATE = 16000;
const FFT_SIZE = 2048;
const BINS = FFT_SIZE / 2 + 1; // 1025
const HOP = 128;
const RING = 256;

/** Frequency bands in Shazam's signature format, in the order they are encoded. */
const BAND_RANGES: Array<[number, number]> = [
  [250, 520],
  [520, 1450],
  [1450, 3500],
  [3500, 5500],
];

/** Sample rate ids used in the signature header. */
const SAMPLE_RATE_IDS: Record<number, number> = { 8000: 1, 11025: 2, 16000: 3, 32000: 4, 44100: 5, 48000: 6 };

interface FrequencyPeak {
  fftPassNumber: number;
  peakMagnitude: number;
  correctedPeakFrequencyBin: number;
}

export interface ShazamSignature {
  /** `data:audio/vnd.shazam.sig;base64,...`, the value Shazam's API expects in `signature.uri`. */
  uri: string;
  /** Length of the sampled audio in milliseconds (`signature.samplems`). */
  samplems: number;
  numberSamples: number;
}

// ---------------------------------------------------------------------------------- FFT

/** numpy.hanning(2050)[1:-1]: a Hann window without its two zero end points. */
const HANNING = (() => {
  const w = new Float64Array(FFT_SIZE);
  const n = FFT_SIZE + 2;
  for (let i = 0; i < FFT_SIZE; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / (n - 1));
  return w;
})();

const BIT_REVERSE = (() => {
  const rev = new Uint16Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  return rev;
})();

const COS = new Float64Array(FFT_SIZE / 2);
const SIN = new Float64Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  COS[i] = Math.cos((-2 * Math.PI * i) / FFT_SIZE);
  SIN[i] = Math.sin((-2 * Math.PI * i) / FFT_SIZE);
}

/** In-place iterative radix-2 FFT of a 2048-point complex signal. */
function fft(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REVERSE[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = SIN[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

// ---------------------------------------------------------------------------------- generator

class SignatureGenerator {
  private samples = new Int16Array(FFT_SIZE);
  private samplesPos = 0;
  private fftOutputs: Float64Array[] = Array.from({ length: RING }, () => new Float64Array(BINS));
  private fftPos = 0;
  private spread: Float64Array[] = Array.from({ length: RING }, () => new Float64Array(BINS));
  private spreadPos = 0;
  private spreadWritten = 0;
  private re = new Float64Array(FFT_SIZE);
  private im = new Float64Array(FFT_SIZE);
  readonly bands: FrequencyPeak[][] = [[], [], [], []];

  process(pcm: Int16Array): void {
    for (let off = 0; off + HOP <= pcm.length; off += HOP) {
      this.doFft(pcm, off);
      this.doPeakSpreading();
      this.spreadWritten++;
      if (this.spreadWritten >= 46) this.doPeakRecognition();
    }
  }

  private doFft(pcm: Int16Array, off: number): void {
    this.samples.set(pcm.subarray(off, off + HOP), this.samplesPos);
    this.samplesPos = (this.samplesPos + HOP) % FFT_SIZE;
    const { re, im } = this;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = this.samples[(this.samplesPos + i) % FFT_SIZE] * HANNING[i];
      im[i] = 0;
    }
    fft(re, im);
    const out = this.fftOutputs[this.fftPos];
    for (let i = 0; i < BINS; i++) {
      out[i] = Math.max((re[i] * re[i] + im[i] * im[i]) / (1 << 17), 0.0000000001);
    }
    this.fftPos = (this.fftPos + 1) % RING;
  }

  private doPeakSpreading(): void {
    const origin = this.fftOutputs[(this.fftPos - 1 + RING) % RING];
    const spread = Float64Array.from(origin);
    for (let p = 0; p < BINS; p++) {
      if (p < BINS - 2) spread[p] = Math.max(spread[p], spread[p + 1], spread[p + 2]);
      let max = spread[p];
      for (const former of [-1, -3, -6]) {
        const f = this.spread[(this.spreadPos + former + RING) % RING];
        if (f[p] > max) max = f[p];
        f[p] = max;
      }
    }
    this.spread[this.spreadPos] = spread;
    this.spreadPos = (this.spreadPos + 1) % RING;
  }

  private doPeakRecognition(): void {
    const fft46 = this.fftOutputs[(this.fftPos - 46 + RING) % RING];
    const spread49 = this.spread[(this.spreadPos - 49 + RING) % RING];
    for (let bin = 10; bin <= 1014; bin++) {
      const v = fft46[bin];
      if (v < 1 / 64 || v < spread49[bin - 1]) continue;

      let maxNeighbor = 0;
      for (const o of [-10, -7, -4, -3, 1, 2, 5, 8]) maxNeighbor = Math.max(maxNeighbor, spread49[bin + o]);
      if (v <= maxNeighbor) continue;

      let maxOther = maxNeighbor;
      for (const o of [-53, -45, 165, 172, 179, 186, 193, 200, 214, 221, 228, 235, 242, 249]) {
        maxOther = Math.max(maxOther, this.spread[(((this.spreadPos + o) % RING) + RING) % RING][bin - 1]);
      }
      if (v <= maxOther) continue;

      const mag = (x: number) => Math.log(Math.max(1 / 64, x)) * 1477.3 + 6144;
      const peakMagnitude = mag(v);
      const before = mag(fft46[bin - 1]);
      const after = mag(fft46[bin + 1]);
      const variation1 = peakMagnitude * 2 - before - after;
      if (!(variation1 > 0)) continue;
      const variation2 = ((after - before) * 32) / variation1;
      const correctedBin = bin * 64 + Math.trunc(variation2);
      const frequencyHz = correctedBin * (SAMPLE_RATE / 2 / 1024 / 64);

      const band = BAND_RANGES.findIndex(([lo, hi]) => frequencyHz >= lo && frequencyHz < hi);
      if (band < 0) continue;
      this.bands[band].push({
        fftPassNumber: this.spreadWritten - 46,
        peakMagnitude: Math.trunc(peakMagnitude) & 0xffff,
        correctedPeakFrequencyBin: correctedBin & 0xffff,
      });
    }
  }
}

// ---------------------------------------------------------------------------------- encoding

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? B64[c & 63] : '=';
  }
  return out;
}

class ByteWriter {
  private buf = new Uint8Array(4096);
  private view = new DataView(this.buf.buffer);
  length = 0;

  private ensure(n: number) {
    if (this.length + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.length + n));
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v: number) {
    this.ensure(1);
    this.view.setUint8(this.length, v);
    this.length += 1;
  }
  u16(v: number) {
    this.ensure(2);
    this.view.setUint16(this.length, v, true);
    this.length += 2;
  }
  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.length, v >>> 0, true);
    this.length += 4;
  }
  bytes(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }
  setU32(at: number, v: number) {
    this.view.setUint32(at, v >>> 0, true);
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

function encode(bands: FrequencyPeak[][], numberSamples: number): Uint8Array {
  const contents = new ByteWriter();
  bands.forEach((peaks, bandIndex) => {
    if (peaks.length === 0) return;
    const pb = new ByteWriter();
    let offset = 0;
    for (const peak of peaks) {
      if (peak.fftPassNumber - offset >= 255) {
        pb.u8(0xff);
        pb.u32(peak.fftPassNumber);
        offset = peak.fftPassNumber;
      }
      pb.u8(peak.fftPassNumber - offset);
      pb.u16(peak.peakMagnitude);
      pb.u16(peak.correctedPeakFrequencyBin);
      offset = peak.fftPassNumber;
    }
    contents.u32(0x60030040 + bandIndex);
    contents.u32(pb.length);
    contents.bytes(pb.result());
    for (let i = 0; i < (4 - (pb.length % 4)) % 4; i++) contents.u8(0);
  });

  const sizeMinusHeader = contents.length + 8;
  const out = new ByteWriter();
  out.u32(0xcafe2580); // magic1
  out.u32(0); // crc32, filled in below
  out.u32(sizeMinusHeader);
  out.u32(0x94119c00); // magic2
  out.u32(0);
  out.u32(0);
  out.u32(0);
  out.u32(SAMPLE_RATE_IDS[SAMPLE_RATE] << 27);
  out.u32(0);
  out.u32(0);
  out.u32(Math.trunc(numberSamples + SAMPLE_RATE * 0.24));
  out.u32((15 << 19) + 0x40000);
  out.u32(0x40000000);
  out.u32(sizeMinusHeader);
  out.bytes(contents.result());

  const bytes = out.result();
  new DataView(bytes.buffer).setUint32(4, crc32(bytes.subarray(8)), true);
  return bytes;
}

// ---------------------------------------------------------------------------------- public API

/** Fingerprints a whole buffer of 16 kHz mono s16 PCM (Shazam wants roughly 3–12 seconds). */
export function createShazamSignature(pcm: Int16Array): ShazamSignature {
  const gen = new SignatureGenerator();
  const usable = pcm.length - (pcm.length % HOP);
  gen.process(pcm.subarray(0, usable));
  const bytes = encode(gen.bands, usable);
  return {
    uri: `data:audio/vnd.shazam.sig;base64,${toBase64(bytes)}`,
    samplems: Math.round((usable / SAMPLE_RATE) * 1000),
    numberSamples: usable,
  };
}

/**
 * Splits a longer sample into windows (12 s each by default, starting every `stepSeconds`) and
 * fingerprints each one, so a caller can try several positions until Shazam finds a match.
 */
export function createShazamSignatures(pcm: Int16Array, windowSeconds = 12, stepSeconds = 4): ShazamSignature[] {
  const win = windowSeconds * SAMPLE_RATE;
  if (pcm.length <= win) return [createShazamSignature(pcm)];
  const step = Math.max(1, stepSeconds) * SAMPLE_RATE;
  const out: ShazamSignature[] = [];
  for (let start = 0; start + win <= pcm.length; start += step) out.push(createShazamSignature(pcm.subarray(start, start + win)));
  return out;
}

/** Little-endian s16 PCM bytes (FFmpeg `-f s16le`) to samples. */
export function s16leToSamples(bytes: Uint8Array): Int16Array {
  const n = Math.floor(bytes.length / 2);
  const out = new Int16Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

const USER_AGENTS = [
  'Dalvik/2.1.0 (Linux; U; Android 5.0.2; VS980 4G Build/LRX22G)',
  'Dalvik/2.1.0 (Linux; U; Android 5.1.1; SM-P905V Build/LMY47X)',
  'Dalvik/2.1.0 (Linux; U; Android 5.0; SM-N9005 Build/LRX21V)',
];

function uuid(): string {
  const hex = '0123456789ABCDEF';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else s += hex[Math.floor(Math.random() * 16)];
  }
  return s;
}

/** Shazam's public tag endpoint, with the same query string the desktop client sends. */
export function shazamEndpoint(): string {
  const params = 'sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&hubv5minorversion=v5.1&hidelb=true&video=v3';
  return `https://amp.shazam.com/discovery/v5/en/US/iphone/-/tag/${uuid()}/${uuid()}?${params}`;
}

/** Sends one fingerprint to Shazam. Returns the raw response, or null when there is no match. */
export async function queryShazam(
  signature: ShazamSignature,
  options: { language?: string; timezone?: string; signal?: AbortSignal } = {}
): Promise<{ matches?: unknown[]; track?: Record<string, any> } | null> {
  const res = await fetch(shazamEndpoint(), {
    method: 'POST',
    body: JSON.stringify({
      timezone: options.timezone || 'Europe/Paris',
      signature: { uri: signature.uri, samplems: signature.samplems },
      timestamp: Date.now(),
      context: {},
      geolocation: {},
    }),
    headers: {
      'X-Shazam-Platform': 'IPHONE',
      'X-Shazam-AppVersion': '14.1.0',
      Accept: '*/*',
      'Content-Type': 'application/json',
      'Accept-Language': options.language || 'en-US',
      'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
    },
    signal: options.signal,
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { matches?: unknown[]; track?: Record<string, any> };
  return data?.matches && data.matches.length > 0 ? data : null;
}
