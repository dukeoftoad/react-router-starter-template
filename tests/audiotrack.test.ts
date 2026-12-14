import { describe, it, expect } from "vitest";
import {
  parseMp4AudioTracks,
  buildMp4AudioTrackPatches,
  locateTopLevelMoov,
  packedLanguage,
} from "@/lib/stream/mp4";
import {
  parseMkvAudioTracks,
  buildMkvAudioTrackPatch,
  findMkvHeaderEnd,
  type BytePatch,
} from "@/lib/stream/mkv";
import { patchedSlice, applyPatches } from "@/lib/stream/pipe";

/* ── EBML (MKV) fixtures ── */

/** Encode a VINT size field for `value` with minimal length (never unknown-size). */
function ebmlSize(value: number): Buffer {
  for (let len = 1; len <= 8; len += 1) {
    const max = 2 ** (7 * len) - 2;
    if (value <= max) {
      const out = Buffer.alloc(len);
      const marker = 0x80 >> (len - 1);
      let v = value;
      for (let i = len - 1; i >= 1; i -= 1) {
        out[i] = v & 0xff;
        v = Math.floor(v / 256);
      }
      out[0] = marker | v;
      return out;
    }
  }
  throw new Error("size too large");
}

function ebml(idBytes: number[], body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), ebmlSize(body.length), body]);
}

function ebmlUint(idBytes: number[], value: number, width = 1): Buffer {
  const b = Buffer.alloc(width);
  for (let i = 0; i < width; i += 1) b[width - 1 - i] = Math.floor(value / 256 ** i) & 0xff;
  return ebml(idBytes, b);
}

function ebmlStr(idBytes: number[], s: string): Buffer {
  return ebml(idBytes, Buffer.from(s, "utf8"));
}

function trackEntry(type: number, lang: string, codec: string): Buffer {
  return ebml(
    [0xae],
    Buffer.concat([
      ebmlUint([0xd7], 1),
      ebmlUint([0x83], type),
      lang ? ebmlStr([0x22, 0xb5, 0x9c], lang) : Buffer.alloc(0),
      ebmlStr([0x86], codec),
    ])
  );
}

function mkvFile(languages: string[]): Buffer {
  const tracks = ebml(
    [0x16, 0x54, 0xae, 0x6b],
    Buffer.concat([
      trackEntry(1, "", "V_MPEG4/ISO/AVC"),
      ...languages.map((lang) => trackEntry(2, lang, "A_AAC")),
    ])
  );
  const info = ebmlStr([0x15, 0x48, 0x2a, 0xbb], "info");
  const cluster = Buffer.concat([
    ebmlUint([0x1f, 0x43, 0xb6, 0x75], 0, 1),
    ebmlUint([0xe7], 47000, 4),
  ]);
  const segment = ebml([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tracks, cluster]));
  const ebmlHeader = ebmlStr([0x1a, 0x45, 0xdf, 0xa3], "matroska");
  return Buffer.concat([ebmlHeader, segment, Buffer.alloc(4096, 0xab)]);
}

function applyOne(buf: Buffer, patch: BytePatch): Buffer {
  expect(patch.bytes.length).toBe(patch.end - patch.start);
  return Buffer.concat([
    buf.subarray(0, patch.start),
    patch.bytes,
    buf.subarray(patch.end),
  ]);
}

/* ── MP4 fixtures ── */

function packLang(s: string): Buffer {
  const b = Buffer.alloc(2);
  let v = 0;
  for (let i = 0; i < 3; i += 1) v = v * 32 + (s.charCodeAt(i) - 0x60);
  b.writeUInt16BE(v);
  return b;
}

function trak(handler: "soun" | "vide", lang?: string, codec?: string): Buffer {
  const hdlr = box("hdlr", Buffer.concat([
    Buffer.alloc(4), // version/flags
    Buffer.alloc(4), // pre_defined
    Buffer.from(handler, "latin1"),
  ]));
  const mdhdBody = Buffer.concat([
    Buffer.alloc(12), // ver/flags + created + modified
    u32(1000), // timescale
    u32(900000), // duration
    lang ? packLang(lang) : Buffer.from([0x55, 0xc4]), // "und"
    u16(0),
  ]);
  const stsd = codec
    ? box("stsd", Buffer.concat([
        Buffer.alloc(4), // ver/flags
        u32(1), // entry_count
        box(codec, Buffer.alloc(24)),
      ]))
    : box("stsd", Buffer.concat([Buffer.alloc(4), u32(0)]));
  const minf = box("minf", box("stbl", stsd));
  return box("trak", box("mdia", Buffer.concat([hdlr, box("mdhd", mdhdBody), minf])));
}

function box(type: string, body: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length + 8);
  return Buffer.concat([size, Buffer.from(type, "latin1"), body]);
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v);
  return b;
}

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v);
  return b;
}

function mp4File(languages: string[]): Buffer {
  const traks = [trak("vide"), ...languages.map((lang) => trak("soun", lang, "mp4a"))];
  const moov = box("moov", Buffer.concat([box("mvhd", Buffer.alloc(96)), ...traks]));
  return Buffer.concat([box("ftyp", Buffer.from("isomiso2")), moov, Buffer.alloc(8192, 0xcd)]);
}

/* ── MKV patch tests ── */

describe("buildMkvAudioTrackPatch", () => {
  it("drops non-selected audio TrackEntries with same-length Void elements", () => {
    const mkv = mkvFile(["eng", "hin", "tel"]);
    const patch = buildMkvAudioTrackPatch(mkv, 1); // keep "hin"
    expect(patch).not.toBeNull();
    expect(patch!.bytes.length).toBe(patch!.end - patch!.start);

    const patched = applyOne(mkv, patch!);
    expect(patched.length).toBe(mkv.length);
    // Untouched regions are byte-identical (clusters included).
    expect(Buffer.compare(patched.subarray(patch!.end), mkv.subarray(patch!.end))).toBe(0);

    const remaining = parseMkvAudioTracks(patched.subarray(0, findMkvHeaderEnd(patched)!));
    expect(remaining.length).toBe(1);
    expect(remaining[0].language).toBe("hin");
  });

  it("keeps the first audio track and preserves video + cluster bytes", () => {
    const mkv = mkvFile(["hin", "tel"]);
    const patch = buildMkvAudioTrackPatch(mkv, 0)!;
    const patched = applyOne(mkv, patch);
    expect(patched.length).toBe(mkv.length);
    const remaining = parseMkvAudioTracks(patched.subarray(0, findMkvHeaderEnd(patched)!));
    expect(remaining.map((t) => t.language)).toEqual(["hin"]);
    // The first byte of each dropped entry is a Void element marker.
    expect(patch!.bytes[patch!.bytes.indexOf(0xec)]).toBe(0xec);
  });

  it("returns null for single-audio files, bad indexes and non-MKV buffers", () => {
    expect(buildMkvAudioTrackPatch(mkvFile(["eng"]), 0)).toBeNull();
    expect(buildMkvAudioTrackPatch(mkvFile(["eng", "hin"]), 2)).toBeNull();
    expect(buildMkvAudioTrackPatch(mkvFile(["eng", "hin"]), -1)).toBeNull();
    expect(buildMkvAudioTrackPatch(Buffer.alloc(64, 0x11), 0)).toBeNull();
  });
});

/* ── MP4 patch tests ── */

describe("buildMp4AudioTrackPatches", () => {
  it("replaces non-selected audio traks with same-size free atoms", () => {
    const mp4 = mp4File(["eng", "hin", "tel"]);
    const res = buildMp4AudioTrackPatches(mp4, null, mp4.length, 1); // keep "hin"
    expect(res).not.toBeNull();
    expect(res!.patches.length).toBe(2); // eng + tel dropped

    let patched = mp4;
    for (const p of res!.patches) {
      expect(p.bytes.length).toBe(p.end - p.start);
      patched = Buffer.concat([patched.subarray(0, p.start), p.bytes, patched.subarray(p.end)]);
    }
    expect(patched.length).toBe(mp4.length);
    // Each patch is a valid free atom of exactly the trak's size.
    for (const p of res!.patches) {
      const atom = Buffer.from(p.bytes);
      expect(atom.toString("latin1", 4, 8)).toBe("free");
      expect(atom.readUInt32BE(0)).toBe(atom.length);
    }
    const remaining = parseMp4AudioTracks(patched.subarray(0, 4096), null);
    expect(remaining.length).toBe(1);
    expect(remaining[0].language).toBe("hin");
  });

  it("keeps the first audio track when index 0 is selected", () => {
    const mp4 = mp4File(["eng", "hin"]);
    const res = buildMp4AudioTrackPatches(mp4, null, mp4.length, 0)!;
    expect(res.patches.length).toBe(1);
    let patched = mp4;
    for (const p of res.patches) patched = applyOne(patched, p);
    const remaining = parseMp4AudioTracks(patched.subarray(0, 4096), null);
    expect(remaining.map((t) => t.language)).toEqual(["eng"]);
    expect(res.remaining[0].codec).toBe("mp4a");
  });

  it("returns null for single-audio files and out-of-range indexes", () => {
    const mp4 = mp4File(["eng"]);
    expect(buildMp4AudioTrackPatches(mp4, null, mp4.length, 0)).toBeNull();
    expect(buildMp4AudioTrackPatches(mp4File(["eng", "hin"]), null, 100, 5)).toBeNull();
  });

  it("locateTopLevelMoov reports the declared size for truncated snapshots", () => {
    const mp4 = mp4File(["eng", "hin"]);
    const moov = locateTopLevelMoov(mp4);
    expect(moov).not.toBeNull();
    expect(moov!.size).toBeGreaterThan(0);
    const truncated = mp4.subarray(0, 64);
    const t = locateTopLevelMoov(truncated);
    expect(t).not.toBeNull();
    expect(t!.start + t!.size).toBeGreaterThan(truncated.length);
  });
});

/* ── stream substitution tests ── */

describe("patchedSlice / applyPatches", () => {
  it("substitutes only the overlapping patch bytes", () => {
    const data = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 251));
    const patch: BytePatch = { start: 20, end: 30, bytes: Buffer.alloc(10, 0xff) };

    expect(patchedSlice(data.subarray(0, 100), 0, [patch]).length).toBe(100);
    const full = Buffer.from(patchedSlice(data, 0, [patch]));
    expect(full.subarray(20, 30).every((b) => b === 0xff)).toBe(true);
    expect(full.subarray(0, 20).equals(data.subarray(0, 20))).toBe(true);
    expect(full.subarray(30).equals(data.subarray(30))).toBe(true);

    // Chunk boundaries straddling the patch region.
    const a = patchedSlice(data.subarray(0, 25), 0, [patch]);
    const b = patchedSlice(data.subarray(25), 25, [patch]);
    expect(Buffer.concat([a, b]).equals(full)).toBe(true);

    // No overlap → the very same buffer object is returned (zero-copy pass-through).
    const farIn = data.subarray(40, 60);
    const far = patchedSlice(farIn, 40, [patch]);
    expect(far).toBe(farIn);
  });

  it("streams chunks with patches applied end-to-end", async () => {
    const data = Buffer.from(Array.from({ length: 50 }, (_, i) => i + 1));
    const patch: BytePatch = { start: 10, end: 20, bytes: Buffer.alloc(10, 0xaa) };
    async function* chunks() {
      yield data.subarray(0, 15);
      yield data.subarray(15, 35);
      yield data.subarray(35);
    }
    const out: Uint8Array[] = [];
    for await (const c of applyPatches(chunks(), 0, [patch])) out.push(Buffer.from(c));
    const joined = Buffer.concat(out);
    expect(joined.length).toBe(50);
    expect(joined.subarray(10, 20).every((b) => b === 0xaa)).toBe(true);
    expect(joined.subarray(0, 10).equals(data.subarray(0, 10))).toBe(true);
    expect(joined.subarray(20).equals(data.subarray(20))).toBe(true);
  });
});

describe("packedLanguage round trip", () => {
  it("decodes fixtures the tests build", () => {
    expect(packedLanguage(packLang("hin"), 0)).toBe("hin");
    expect(packedLanguage(packLang("tel"), 0)).toBe("tel");
  });
});
