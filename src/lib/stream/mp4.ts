/**
 * Lightweight ISO-BMFF (MP4/M4V/MOV) box parser for audio-track metadata.
 *
 * Reads only the `moov` atom header structure — never media samples — so a
 * 256 KB head + 256 KB tail of the file is enough. This powers the
 * /api/stream/{token}/tracks endpoint that lets every client (including
 * browsers without the WebKit audioTracks API) display the audio languages
 * contained in a file before or during playback.
 *
 * Pure functions: Buffer in, metadata out. Covered by tests/trackmeta.test.ts.
 */

import type { BytePatch } from "./mkv";

export interface Mp4AudioTrack {
  /** Index among AUDIO tracks only (0 = first audio track in the file). */
  index: number;
  /** Raw packed language as ISO-639-2/T ("hin", "eng", "und"…). */
  language: string;
  /** First sample-entry 4CC in stsd ("mp4a", "ac-3", "ec-3", "Opus"…). */
  codec: string | null;
}

interface Box {
  type: string;
  /** Offset of the box start (its size field). */
  start: number;
  /** Offset of the box body (after size + type fields). */
  bodyStart: number;
  /** End offset of the box body (exclusive). */
  bodyEnd: number;
}

function readU32(buf: Buffer, offset: number): number {
  return buf.readUInt32BE(offset);
}

function readU64(buf: Buffer, offset: number): number {
  // JS Number is exact up to 2^53 — plenty for any media file box size.
  return buf.readBigUInt64BE(offset) <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(buf.readBigUInt64BE(offset))
    : Number.MAX_SAFE_INTEGER;
}

function typeAt(buf: Buffer, offset: number): string {
  return buf.toString("latin1", offset, offset + 4);
}

/**
 * Iterate the child boxes of a container region.
 * Handles 32-bit sizes, 64-bit largesize, and size==0 ("to end of buffer").
 * Stops silently at truncated/garbage input.
 */
function iterBoxes(buf: Buffer, start: number, end: number, cb: (box: Box) => void): void {
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32(buf, pos);
    const type = typeAt(buf, pos + 4);
    let headerLen = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = readU64(buf, pos + 8);
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos; // box extends to end of enclosing buffer
    }
    if (size < headerLen) return; // corrupt — stop rather than loop forever
    const bodyStart = pos + headerLen;
    const boxEnd = Math.min(pos + size, end);
    if (bodyStart > boxEnd) return;
    cb({ type, start: pos, bodyStart, bodyEnd: boxEnd });
    pos = pos + size;
    if (pos <= pos - size) return; // overflow guard
  }
}

function findBox(
  buf: Buffer,
  start: number,
  end: number,
  type: string
): Box | null {
  let found: Box | null = null;
  iterBoxes(buf, start, end, (box) => {
    if (!found && box.type === type) found = box;
  });
  return found;
}

/** Decode a 16-bit packed ISO-639-2 language field ("hin" → "hin", 0x55C4 → "und"). */
export function packedLanguage(buf: Buffer, offset: number): string {
  const v = buf.readUInt16BE(offset);
  const chars: string[] = [];
  for (let shift = 10; shift >= 0; shift -= 5) {
    const c = (v >> shift) & 0x1f;
    if (c === 0) continue;
    chars.push(String.fromCharCode(0x60 + c));
  }
  return chars.join("") || "und";
}

function findDescendant(buf: Buffer, start: number, end: number, path: string[]): Box | null {
  let cursorStart = start;
  let cursorEnd = end;
  let found: Box | null = null;
  for (const type of path) {
    found = findBox(buf, cursorStart, cursorEnd, type);
    if (!found) return null;
    cursorStart = found.bodyStart;
    cursorEnd = found.bodyEnd;
  }
  return found;
}

function parseTrakAudio(buf: Buffer, start: number, end: number): Omit<Mp4AudioTrack, "index"> | null {
  const mdia = findBox(buf, start, end, "mdia");
  if (!mdia) return null;

  const hdlr = findBox(buf, mdia.bodyStart, mdia.bodyEnd, "hdlr");
  if (!hdlr || hdlr.bodyEnd - hdlr.bodyStart < 12) return null;
  const handler = typeAt(buf, hdlr.bodyStart + 8); // version/flags(4) + pre_defined(4) + handler(4)
  if (handler !== "soun") return null;

  const mdhd = findBox(buf, mdia.bodyStart, mdia.bodyEnd, "mdhd");
  let language = "und";
  if (mdhd && mdhd.bodyEnd - mdhd.bodyStart >= 6) {
    const version = buf[mdhd.bodyStart];
    // v0: ver/flags(4)+created(4)+modified(4)+timescale(4)+duration(4) → lang @20
    // v1: ver/flags(4)+created(8)+modified(8)+timescale(4)+duration(8) → lang @24
    const langOffset = mdhd.bodyStart + (version === 1 ? 24 : 20);
    if (langOffset + 2 <= mdhd.bodyEnd) language = packedLanguage(buf, langOffset);
  }

  const stsd = findDescendant(buf, mdia.bodyStart, mdia.bodyEnd, ["minf", "stbl", "stsd"]);
  let codec: string | null = null;
  if (stsd && stsd.bodyEnd - stsd.bodyStart >= 16) {
    // ver/flags(4) + entry_count(4) + first entry: size(4) + format 4CC(4)
    codec = typeAt(buf, stsd.bodyStart + 12);
    if (!/^[a-zA-Z0-9 \-]{4}$/.test(codec)) codec = null;
  }

  return { language, codec };
}

/** Find the moov box across a head and/or tail snapshot. Returns null when absent/truncated. */
function locateMoov(
  head: Buffer,
  tail: Buffer | null
): { buf: Buffer; box: Box } | null {
  const headMoov = findBox(head, 0, head.length, "moov");
  if (headMoov && headMoov.bodyEnd <= head.length && headMoov.bodyEnd - headMoov.bodyStart >= 8) {
    return { buf: head, box: headMoov };
  }
  if (tail) {
    const tailMoov = findBox(tail, 0, tail.length, "moov");
    if (tailMoov && tailMoov.bodyEnd <= tail.length && tailMoov.bodyEnd - tailMoov.bodyStart >= 8) {
      return { buf: tail, box: tailMoov };
    }
  }
  return null;
}

/** Locate the top-level moov atom in a head/tail snapshot. Returns the
 * snapshot-relative atom start and its DECLARED size (may exceed the snapshot
 * when truncated), or null when no top-level moov is visible. */
export function locateTopLevelMoov(snapshot: Buffer): { start: number; size: number } | null {
  try {
    let pos = 0;
    while (pos + 8 <= snapshot.length) {
      let size = readU32(snapshot, pos);
      if (size === 1) {
        if (pos + 16 > snapshot.length) return null;
        size = readU64(snapshot, pos + 8);
      } else if (size === 0) {
        size = snapshot.length - pos;
      }
      if (size < 8) return null;
      if (typeAt(snapshot, pos + 4) === "moov") return { start: pos, size };
      pos += size;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parse audio-track metadata from an MP4 head snapshot (first N bytes) and,
 * when the moov lives at the end of the file, a tail snapshot (last N bytes).
 * Returns [] for non-MP4 data, truncated moov atoms or files with no audio.
 */
export function parseMp4AudioTracks(head: Buffer, tail: Buffer | null = null): Mp4AudioTrack[] {
  try {
    if (head.length < 12) return [];
    // Quick container check: first top-level box of an MP4/MOV is normally ftyp
    // (some muxers omit it — allow any parseable box walk).
    const moov = locateMoov(head, tail);
    if (!moov) return [];

    const tracks: Mp4AudioTrack[] = [];
    iterBoxes(moov.buf, moov.box.bodyStart, moov.box.bodyEnd, (trak) => {
      if (trak.type !== "trak") return;
      const audio = parseTrakAudio(moov.buf, trak.bodyStart, trak.bodyEnd);
      if (audio) tracks.push({ index: tracks.length, ...audio });
    });
    return tracks;
  } catch {
    return [];
  }
}

/* --------------------------------------------------------------------------
 * Audio-track selection patching (?audio=N)
 *
 * Browsers without the WebKit audioTracks API always decode the FIRST audio
 * trak in moov. To switch tracks we rewrite moov in place: every non-selected
 * audio trak atom is replaced by a `free` atom of exactly the same byte size,
 * so chunk offsets (stco) stay valid and the total file size is unchanged.
 * ------------------------------------------------------------------------ */

export interface Mp4PatchResult {
  /** One same-length substitution per dropped audio trak. */
  patches: BytePatch[];
  /** Metadata of the audio tracks that REMAIN after the patch. */
  remaining: Mp4AudioTrack[];
}

/**
 * Build trak-removal patches so only audio track `keepAudioIndex` (0-based
 * among audio traks) stays in the served stream. `head`/`tail` are the file
 * prefix/suffix snapshots (as fetched by the stream route), `total` the exact
 * file size — needed to translate tail-snapshot offsets into file offsets.
 * Returns null when the moov cannot be parsed or there are fewer than two
 * audio tracks.
 */
export function buildMp4AudioTrackPatches(
  head: Buffer,
  tail: Buffer | null,
  total: number,
  keepAudioIndex: number
): Mp4PatchResult | null {
  try {
    if (head.length < 12) return null;
    const moov = locateMoov(head, tail);
    if (!moov) return null;
    const snapshot = moov.buf;
    const snapshotIsTail = tail !== null && snapshot === tail;
    const base = snapshotIsTail ? total - tail!.length : 0;
    if (base < 0) return null;

    interface TrakInfo {
      box: Box;
      audio: (Omit<Mp4AudioTrack, "index"> & { index: number }) | null;
    }
    const traks: TrakInfo[] = [];
    iterBoxes(snapshot, moov.box.bodyStart, moov.box.bodyEnd, (trak) => {
      if (trak.type !== "trak") return;
      const audio = parseTrakAudio(snapshot, trak.bodyStart, trak.bodyEnd);
      traks.push({
        box: trak,
        audio: audio ? { index: traks.filter((t) => t.audio).length, ...audio } : null,
      });
    });

    const audioTraks = traks.filter((t) => t.audio !== null);
    if (audioTraks.length < 2) return null; // nothing to switch
    if (!Number.isInteger(keepAudioIndex) || keepAudioIndex < 0 || keepAudioIndex >= audioTraks.length) {
      return null;
    }
    const keep = audioTraks[keepAudioIndex].audio!;

    const patches: BytePatch[] = [];
    for (const trak of audioTraks) {
      if (trak.audio!.index === keep.index) continue;
      // Atom header is 8 bytes (size + type) or 16 with largesize; a trak atom
      // is always far below 4 GB, so the 32-bit form is what muxers emit.
      const atomSize = trak.box.bodyEnd - trak.box.bodyStart + (trak.box.bodyStart - trak.box.start);
      if (atomSize < 8 || atomSize >= 2 ** 32) return null;
      const bytes = Buffer.alloc(atomSize);
      bytes.writeUInt32BE(atomSize, 0);
      bytes.write("free", 4, "latin1");
      const absStart = base + trak.box.start;
      patches.push({ start: absStart, end: absStart + atomSize, bytes });
    }
    if (patches.length === 0) return null;
    return { patches, remaining: [{ ...keep, index: 0 }] };
  } catch {
    return null;
  }
}
