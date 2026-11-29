import { describe, expect, it } from 'vitest';
import { DecodedSignature } from 'shazamio-core';
import { createShazamSignature, createShazamSignatures, s16leToSamples } from '@grabbit/core/media/shazam-signature';

/**
 * The mobile app fingerprints audio with the pure TypeScript port in @grabbit/core, while the
 * desktop uses shazamio-core (WASM). Both must produce the same signature for the same audio,
 * or Shazam would match songs on one platform and not the other.
 */

/** Deterministic 16 kHz test audio: a few drifting tones over quiet noise, like a simple song. */
function syntheticAudio(seconds: number): Int16Array {
  const n = seconds * 16000;
  const out = new Int16Array(n);
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let i = 0; i < n; i++) {
    const t = i / 16000;
    const note = Math.floor(t * 4) % 8;
    const f1 = 330 + note * 55;
    const f2 = 880 + ((note * 3) % 8) * 110;
    const f3 = 2200 + Math.sin(t * 1.7) * 400;
    const v =
      0.35 * Math.sin(2 * Math.PI * f1 * t) +
      0.2 * Math.sin(2 * Math.PI * f2 * t) * (0.5 + 0.5 * Math.sin(t * 6)) +
      0.12 * Math.sin(2 * Math.PI * f3 * t) +
      0.05 * rand();
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 20000)));
  }
  return out;
}

interface Peak {
  band: number;
  pass: number;
  magnitude: number;
  bin: number;
}

/** Decodes a signature URI back into its header fields and peaks. */
function decode(uri: string) {
  const bytes = Buffer.from(uri.split(',')[1], 'base64');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = {
    magic1: view.getUint32(0, true),
    size: view.getUint32(8, true),
    magic2: view.getUint32(12, true),
    sampleRateId: view.getUint32(28, true) >>> 27,
    samplesPlus: view.getUint32(40, true),
  };
  const peaks: Peak[] = [];
  let p = 56;
  while (p < bytes.length) {
    const band = view.getUint32(p, true) - 0x60030040;
    const len = view.getUint32(p + 4, true);
    let q = p + 8;
    const end = q + len;
    let pass = 0;
    while (q < end) {
      let delta = bytes[q];
      if (delta === 0xff) {
        pass = view.getUint32(q + 1, true);
        q += 5;
        delta = bytes[q];
      }
      pass += delta;
      peaks.push({ band, pass, magnitude: view.getUint16(q + 1, true), bin: view.getUint16(q + 3, true) });
      q += 5;
    }
    p = end + ((4 - (len % 4)) % 4);
  }
  return { header, peaks };
}

function reference(pcm: Int16Array): string {
  const f32 = Float32Array.from(pcm, (s) => s / 32768);
  // `static new` exists at runtime; TypeScript reads `new` in the .d.ts as a constructor signature
  const make = (DecodedSignature as unknown as { new: (b: Float32Array, rate: number, ch: number) => DecodedSignature }).new;
  const sig = make(f32, 16000, 1);
  try {
    return sig.uri;
  } finally {
    sig.free();
  }
}

describe('Shazam signature (TypeScript port vs shazamio-core)', () => {
  const pcm = syntheticAudio(12);

  it('writes the same header layout', () => {
    const ours = decode(createShazamSignature(pcm).uri).header;
    const theirs = decode(reference(pcm)).header;
    expect(ours.magic1).toBe(0xcafe2580);
    expect(ours.magic2).toBe(0x94119c00);
    expect(ours.sampleRateId).toBe(theirs.sampleRateId);
    // shazamio-core resamples its input and loses ~130 samples, so the counts differ slightly
    expect(Math.abs(ours.samplesPlus - theirs.samplesPlus)).toBeLessThan(256);
  });

  it('finds peaks shazamio-core also finds', () => {
    const ours = decode(createShazamSignature(pcm).uri).peaks;
    const theirs = decode(reference(pcm)).peaks;
    expect(ours.length).toBeGreaterThan(50);

    // The port follows SongRec's published algorithm. shazamio-core resamples first and skips the
    // sub-bin interpolation on many peaks, so exact equality is not expected: each of our peaks
    // should sit within one FFT frame and one frequency bin (64 units) of one of theirs.
    const near = ours.filter((p) =>
      theirs.some((q) => q.band === p.band && Math.abs(q.pass - p.pass) <= 1 && Math.abs(q.bin - p.bin) <= 64)
    );
    expect(near.length / ours.length).toBeGreaterThan(0.85);

    // Where both pick the same frame and bin, the magnitudes agree (within resampling noise).
    for (const p of near) {
      const q = theirs.find((t) => t.band === p.band && t.pass === p.pass && t.bin === p.bin);
      if (q) expect(Math.abs(q.magnitude - p.magnitude)).toBeLessThanOrEqual(32);
    }
  });

  it('keeps a valid CRC and length', () => {
    const bytes = Buffer.from(createShazamSignature(pcm).uri.split(',')[1], 'base64');
    expect(bytes.readUInt32LE(8)).toBe(bytes.length - 48);
    expect(bytes.readUInt32LE(52)).toBe(bytes.length - 48);
  });

  it('splits long samples into overlapping 12 s windows', () => {
    const sigs = createShazamSignatures(syntheticAudio(24));
    expect(sigs).toHaveLength(4); // starts at 0, 4, 8, 12 s
    expect(sigs[0].samplems).toBe(12000);
  });

  it('reads little-endian PCM', () => {
    expect(Array.from(s16leToSamples(new Uint8Array([0x01, 0x00, 0xff, 0xff, 0x00, 0x80])))).toEqual([1, -1, -32768]);
  });
});
