import { describe, it, expect } from "vitest";
import { parseMp4AudioTracks, packedLanguage } from "@/lib/stream/mp4";
import { parseMkvAudioTracks } from "@/lib/stream/mkv";

/* ── MP4 / ISO-BMFF fixtures ── */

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

/** Minimal audio trak: mdia{hdlr('soun'), mdhd(lang), minf{stbl{stsd(codec)}}}. */
function audioTrak(language: string, codec: string): Buffer {
  const hdlr = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("soun", "latin1"), Buffer.alloc(12)]));
  const mdhd = box("mdhd", Buffer.concat([
    Buffer.from([0, 0, 0, 0]), // version 0 + flags
    u32(0), u32(0), u32(1000), u32(0),
    packedLanguageBuffer(language),
    u16(0),
  ]));
  const stsd = box("stsd", Buffer.concat([
    Buffer.from([0, 0, 0, 0]), // version + flags
    u32(1), // entry count
    box(codec, Buffer.alloc(20)),
  ]));
  const stbl = box("stbl", stsd);
  const minf = box("minf", stbl);
  return box("trak", box("mdia", Buffer.concat([hdlr, mdhd, minf])));
}

function videoTrak(): Buffer {
  const hdlr = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide", "latin1"), Buffer.alloc(12)]));
  const mdhd = box("mdhd", Buffer.concat([
    Buffer.from([0, 0, 0, 0]),
    u32(0), u32(0), u32(1000), u32(0),
    packedLanguageBuffer("und"),
    u16(0),
  ]));
  return box("trak", box("mdia", Buffer.concat([hdlr, mdhd])));
}

/** Pack a 3-letter ISO-639-2 code into the 16-bit MP4 language field. */
function packedLanguageBuffer(code: string): Buffer {
  const a = code.charCodeAt(0) - 0x60;
  const b = code.charCodeAt(1) - 0x60;
  const c = code.charCodeAt(2) - 0x60;
  return u16((a << 10) | (b << 5) | c);
}

const FTYP = box("ftyp", Buffer.from("isom", "latin1"));

describe("packedLanguage", () => {
  it("decodes packed ISO-639-2 codes", () => {
    expect(packedLanguage(packedLanguageBuffer("hin"), 0)).toBe("hin");
    expect(packedLanguage(packedLanguageBuffer("eng"), 0)).toBe("eng");
    expect(packedLanguage(u16(0x55c4), 0)).toBe("und"); // common "undefined" value
  });
});

describe("parseMp4AudioTracks", () => {
  it("lists audio tracks with language and codec, skipping video traks", () => {
    const moov = box("moov", Buffer.concat([
      box("mvhd", Buffer.alloc(100)),
      videoTrak(),
      audioTrak("hin", "mp4a"),
      audioTrak("eng", "ac-3"),
    ]));
    const head = Buffer.concat([FTYP, moov]);
    const tracks = parseMp4AudioTracks(head);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({ index: 0, language: "hin", codec: "mp4a" });
    expect(tracks[1]).toMatchObject({ index: 1, language: "eng", codec: "ac-3" });
  });

  it("finds a moov atom that lives at the end of the file (tail snapshot)", () => {
    const moov = box("moov", audioTrak("tam", "ec-3"));
    const head = Buffer.concat([FTYP, box("mdat", Buffer.alloc(400 * 1024))]);
    const tail = Buffer.concat([box("free", Buffer.alloc(400 * 1024)), moov]);
    expect(parseMp4AudioTracks(head, tail)).toMatchObject([
      { index: 0, language: "tam", codec: "ec-3" },
    ]);
  });

  it("handles 64-bit largesize boxes", () => {
    const inner = audioTrak("kan", "mp4a"); // moov body = the trak itself
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(inner.length + 16));
    const largesizeMarker = u32(1); // size==1 → 64-bit largesize follows the type
    const moov = Buffer.concat([largesizeMarker, Buffer.from("moov", "latin1"), size, inner]);
    const head = Buffer.concat([FTYP, moov]);
    expect(parseMp4AudioTracks(head)).toMatchObject([{ index: 0, language: "kan" }]);
  });

  it("returns [] for truncated, non-MP4 or empty input", () => {
    const moov = box("moov", audioTrak("hin", "mp4a"));
    expect(parseMp4AudioTracks(Buffer.concat([FTYP, moov.subarray(0, 10)]))).toEqual([]);
    expect(parseMp4AudioTracks(Buffer.alloc(0))).toEqual([]);
    expect(parseMp4AudioTracks(Buffer.from("not an mp4 at all, nowhere near"))).toEqual([]);
  });

  it("returns [] when the file has no audio tracks", () => {
    const moov = box("moov", videoTrak());
    expect(parseMp4AudioTracks(Buffer.concat([FTYP, moov]))).toEqual([]);
  });
});

/* ── MKV / EBML fixtures ── */

function ebml(id: number[], size: number, body: Buffer): Buffer;
function ebml(id: number[], body: Buffer): Buffer; // 1-byte size form
function ebml(id: number[], a: number | Buffer, b?: Buffer): Buffer {
  if (typeof a === "number") {
    const size = Buffer.alloc(a > 126 ? 2 : 1);
    if (a > 126) size.writeUInt16BE(0x4000 + a);
    else size.writeUInt8(0x80 + a);
    return Buffer.concat([Buffer.from(id), size, b!]);
  }
  // 1-byte VINT size: marker bit (0x80) + body length
  return Buffer.concat([Buffer.from(id), Buffer.from([0x80 + a.length]), a]);
}

const EBML_HEADER = ebml([0x1a, 0x45, 0xdf, 0xa3], Buffer.alloc(8));
const SEGMENT_INFO = ebml([0x15, 0x49, 0xa9, 0x66], Buffer.alloc(16));

function mkvTrackEntry(type: number, opts: { language?: string; ietf?: string; name?: string; codec?: string }): Buffer {
  const parts: Buffer[] = [
    ebml([0x83], Buffer.from([type])), // TrackType
  ];
  if (opts.language) parts.push(ebml([0x22, 0xb5, 0x9c], Buffer.from(opts.language, "utf8")));
  if (opts.ietf) parts.push(ebml([0x22, 0xb5, 0x9d], Buffer.from(opts.ietf, "utf8")));
  if (opts.name) parts.push(ebml([0x53, 0x6e], Buffer.from(opts.name, "utf8")));
  if (opts.codec) parts.push(ebml([0x86], Buffer.from(opts.codec, "utf8")));
  return ebml([0xae], Buffer.concat(parts)); // TrackEntry
}

function mkvHeader(tracks: Buffer): Buffer {
  return Buffer.concat([EBML_HEADER, ebml([0x18, 0x53, 0x80, 0x67], Buffer.concat([SEGMENT_INFO, tracks]))]);
}

describe("parseMkvAudioTracks", () => {
  it("lists audio entries with language, name and codec from the Tracks element", () => {
    const tracks = ebml([0x16, 0x54, 0xae, 0x6b], Buffer.concat([
      mkvTrackEntry(1, { codec: "V_MPEG4/ISO/AVC" }), // video
      mkvTrackEntry(2, { language: "hin", name: "Hindi 5.1", codec: "A_AC3" }),
      mkvTrackEntry(2, { language: "eng", ietf: "en", codec: "A_AAC" }),
    ]));
    const parsed = parseMkvAudioTracks(mkvHeader(tracks));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ index: 0, language: "hin", name: "Hindi 5.1", codec: "A_AC3" });
    expect(parsed[1]).toMatchObject({ index: 1, language: "eng", languageIetf: "en", codec: "A_AAC" });
  });

  it("returns [] for buffers without a Tracks element or with garbage", () => {
    expect(parseMkvAudioTracks(Buffer.alloc(64, 0x7f))).toEqual([]);
    expect(parseMkvAudioTracks(EBML_HEADER)).toEqual([]);
    expect(parseMkvAudioTracks(Buffer.alloc(0))).toEqual([]);
  });
});
