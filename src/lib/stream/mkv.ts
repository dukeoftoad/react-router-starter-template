/**
 * Lightweight Matroska (MKV) EBML helpers for server-side Cluster-aligned seeking.
 *
 * LG webOS 4.x (<video> / WebAppManager) marks HTTP-streamed MKV files as
 * non-seekable (video.seekable.length === 0). By splicing the original MKV
 * header (EBML + Segment Info + Tracks) with a Cluster at the target timestamp,
 * the TV plays a 100% valid MKV stream starting at the requested position with
 * zero transcoding or native ffmpeg dependency.
 */

const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75] as const;
const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67] as const;

/** Read an unsigned EBML VINT (returns value + byte length, or null). */
function readVint(buf: Buffer, offset: number): { value: number; length: number; unknown: boolean } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const b = buf[offset + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { value, length, unknown: allOnes };
}

/** Read an unsigned big-endian integer of `len` bytes. */
function readUint(buf: Buffer, offset: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len && offset + i < buf.length; i += 1) {
    v = v * 256 + buf[offset + i];
  }
  return v;
}

/**
 * Parse the Timecode (0xE7) inside a Cluster starting at `clusterOffset`.
 * Returns timecode in raw ticks (typically milliseconds), or null if invalid.
 */
function parseClusterTimecode(buf: Buffer, clusterOffset: number): number | null {
  if (clusterOffset + 6 >= buf.length) return null;
  const sizeVint = readVint(buf, clusterOffset + 4);
  if (!sizeVint) return null;
  const bodyStart = clusterOffset + 4 + sizeVint.length;
  // Timecode element (0xE7) is normally within the first few children of a Cluster.
  const scanEnd = Math.min(buf.length - 3, bodyStart + 48);
  for (let p = bodyStart; p < scanEnd; p += 1) {
    if (buf[p] === 0xe7) {
      const tcLen = readVint(buf, p + 1);
      if (tcLen && tcLen.value >= 1 && tcLen.value <= 8 && p + 1 + tcLen.length + tcLen.value <= buf.length) {
        return readUint(buf, p + 1 + tcLen.length, tcLen.value);
      }
    }
  }
  return null;
}

/**
 * Find the byte offset of the first valid MKV Cluster in the initial header chunk.
 * Everything before this offset is the EBML header + Segment Info + Tracks.
 */
export function findMkvHeaderEnd(buf: Buffer): number | null {
  for (let i = 0; i <= buf.length - 12; i += 1) {
    if (
      buf[i] === CLUSTER_ID[0] &&
      buf[i + 1] === CLUSTER_ID[1] &&
      buf[i + 2] === CLUSTER_ID[2] &&
      buf[i + 3] === CLUSTER_ID[3]
    ) {
      const tc = parseClusterTimecode(buf, i);
      if (tc !== null) return i;
    }
  }
  return null;
}

/**
 * Scan a chunk at `baseOffset` for valid MKV Clusters and return the Cluster
 * whose timestamp is closest to `targetSec` (or the first Cluster if `targetSec <= 0`).
 */
export function findMkvClusterInChunk(
  buf: Buffer,
  baseOffset: number,
  targetSec = 0,
  timecodeScaleNs = 1_000_000
): { offset: number; timeSec: number } | null {
  let best: { offset: number; timeSec: number } | null = null;
  let bestDiff = Infinity;

  for (let i = 0; i <= buf.length - 12; i += 1) {
    if (
      buf[i] === CLUSTER_ID[0] &&
      buf[i + 1] === CLUSTER_ID[1] &&
      buf[i + 2] === CLUSTER_ID[2] &&
      buf[i + 3] === CLUSTER_ID[3]
    ) {
      const tc = parseClusterTimecode(buf, i);
      if (tc !== null) {
        const timeSec = (tc * timecodeScaleNs) / 1_000_000_000;
        const candidate = { offset: baseOffset + i, timeSec };
        if (targetSec <= 0) return candidate;
        const diff = Math.abs(timeSec - targetSec);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = candidate;
        }
        // Clusters are chronological; once we pass targetSec, the closest is already found.
        if (timeSec >= targetSec) return best;
      }
    }
  }
  return best;
}

export interface MkvAudioTrack {
  /** Index among AUDIO entries in the Tracks element. */
  index: number;
  /** Legacy ISO-639-2 language ("hin") or "" when absent. */
  language: string;
  /** BCP-47 LanguageIETF ("hi-IN") or "" when absent. */
  languageIetf: string;
  /** Track Name element (human label) or "". */
  name: string;
  /** CodecID ("A_AAC", "A_AC3"…). */
  codec: string;
}

/** Read an EBML element ID VINT (marker bits preserved: 0xAE → 0xAE). */
function readEbmlId(buf: Buffer, offset: number): { id: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (offset + length > buf.length) return null;
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + buf[offset + i];
  return { id: value, length };
}

/** Compare an EBML ID against a fixed byte pattern. */
function idMatches(id: number, bytes: readonly number[]): boolean {
  let value = 0;
  for (const b of bytes) value = value * 256 + b;
  return id === value;
}

/**
 * Iterate the direct children of an EBML master element spanning
 * [start, end), invoking cb(id, bodyStart, bodyLen) for each.
 * Tolerates unknown-size (all-ones) child elements.
 */
function iterEbmlChildren(
  buf: Buffer,
  start: number,
  end: number,
  cb: (id: number, bodyStart: number, bodyLen: number) => void
): void {
  let pos = start;
  while (pos < end) {
    const id = readEbmlId(buf, pos);
    if (!id) return;
    const size = readVint(buf, pos + id.length);
    if (!size) return;
    const bodyStart = pos + id.length + size.length;
    const bodyLen = size.unknown ? end - bodyStart : size.value;
    if (bodyStart > end) return;
    cb(id.id, bodyStart, Math.min(bodyLen, end - bodyStart));
    if (size.unknown) return;
    pos = bodyStart + bodyLen;
  }
}

/**
 * Parse audio track metadata from an MKV header buffer (EBML + Segment Info +
 * Tracks — the same snapshot the MKV cluster-seek splicer already fetches).
 * Returns one entry per audio TrackEntry, in file order.
 */
export function parseMkvAudioTracks(headerBuf: Buffer): MkvAudioTrack[] {
  try {
    const tracks: MkvAudioTrack[] = [];
    let audioIndex = 0;
    const TRACKS_ID = [0x16, 0x54, 0xae, 0x6b];
    const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67];
    const TRACK_ENTRY_ID = 0xae;
    const TRACK_TYPE_ID = 0x83;
    const LANGUAGE_ID = [0x22, 0xb5, 0x9c];
    const LANGUAGE_IETF_ID = [0x22, 0xb5, 0x9d];
    const NAME_ID = 0x536e; // "Name" element, 2-byte ID
    const CODEC_ID = 0x86;

    const parseTracksBody = (bodyStart: number, bodyLen: number) => {
      iterEbmlChildren(headerBuf, bodyStart, bodyStart + bodyLen, (entryId, entryStart, entryLen) => {
        if (entryId !== TRACK_ENTRY_ID) return;
        const info = {
          language: "",
          languageIetf: "",
          name: "",
          codec: "",
          type: 0,
        };
        iterEbmlChildren(headerBuf, entryStart, entryStart + entryLen, (childId, childStart, childLen) => {
          const str = () => headerBuf.toString("utf8", childStart, childStart + childLen);
          if (childId === TRACK_TYPE_ID) {
            info.type = readUint(headerBuf, childStart, childLen);
          } else if (childId === NAME_ID) {
            info.name = str();
          } else if (childId === CODEC_ID) {
            info.codec = str();
          } else if (idMatches(childId, LANGUAGE_ID)) {
            info.language = str();
          } else if (idMatches(childId, LANGUAGE_IETF_ID)) {
            info.languageIetf = str();
          }
        });
        if (info.type === 2) {
          tracks.push({
            index: audioIndex,
            language: info.language,
            languageIetf: info.languageIetf,
            name: info.name,
            codec: info.codec,
          });
          audioIndex += 1;
        }
      });
    };

    iterEbmlChildren(headerBuf, 0, headerBuf.length, (topId, topStart, topLen) => {
      if (idMatches(topId, TRACKS_ID)) {
        // A bare Tracks element was passed in.
        parseTracksBody(topStart, topLen);
      } else if (idMatches(topId, SEGMENT_ID)) {
        // Normal case: EBML header + Segment(Info, Tracks, Cluster…).
        iterEbmlChildren(headerBuf, topStart, topStart + topLen, (segId, segStart, segLen) => {
          if (idMatches(segId, TRACKS_ID)) parseTracksBody(segStart, segLen);
        });
      }
    });
    return tracks;
  } catch {
    return [];
  }
}

/**
 * Patch the Segment element's size to "unknown" (0x01FFFFFFFFFFFFFF) when it
 * uses an 8-byte VINT so a spliced MKV stream plays cleanly to EOF.
 */
export function patchSegmentSizeUnknown(header: Uint8Array): Uint8Array {
  const out = Buffer.from(header);
  for (let i = 0; i <= Math.min(out.length - 12, 128); i += 1) {
    if (
      out[i] === SEGMENT_ID[0] &&
      out[i + 1] === SEGMENT_ID[1] &&
      out[i + 2] === SEGMENT_ID[2] &&
      out[i + 3] === SEGMENT_ID[3]
    ) {
      const sizeVint = readVint(out, i + 4);
      if (sizeVint && sizeVint.length === 8 && !sizeVint.unknown) {
        out[i + 4] = 0x01;
        for (let k = 1; k < 8; k += 1) out[i + 4 + k] = 0xff;
      }
      break;
    }
  }
  return out;
}

/* --------------------------------------------------------------------------
 * Audio-track selection patching (?audio=N)
 *
 * A browser without the WebKit audioTracks API (Chrome/Edge/Firefox) always
 * decodes the FIRST audio TrackEntry. To let those browsers switch tracks we
 * rewrite the Tracks element in place: every non-selected audio TrackEntry is
 * replaced by an EBML Void element of exactly the same byte length, so every
 * other byte of the file — including all Cluster offsets and the total file
 * size — stays identical and HTTP Range / seek logic is untouched.
 * ------------------------------------------------------------------------ */

/** A same-length byte substitution over an absolute file range. */
export interface BytePatch {
  /** File byte where the substitution begins (inclusive). */
  start: number;
  /** File byte where the substitution ends (exclusive). */
  end: number;
  /** Replacement bytes; length MUST equal end - start. */
  bytes: Uint8Array;
}

/** Encode an EBML VINT size field for `value` using exactly `length` bytes. */
function encodeVintSize(value: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  const marker = 0x80 >> (length - 1);
  let v = value;
  for (let i = length - 1; i >= 1; i -= 1) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  out[0] = marker | v;
  return out;
}

/** Build an EBML Void (0xEC) element that occupies exactly `total` bytes. */
function buildVoid(total: number): Buffer | null {
  if (total < 3) return null;
  for (let lenSize = 1; lenSize <= 4; lenSize += 1) {
    const content = total - 1 - lenSize;
    // An all-ones payload would encode "unknown size", so keep one value spare.
    const max = 2 ** (7 * lenSize) - 2;
    if (content >= 0 && content <= max) {
      const out = Buffer.alloc(total);
      out[0] = 0xec;
      encodeVintSize(content, lenSize).copy(out, 1);
      return out;
    }
  }
  return null;
}

/**
 * Rewrite the MKV Tracks element so only audio track `keepAudioIndex`
 * (0-based among audio entries) remains, replacing the other audio
 * TrackEntries with same-size Void elements.
 *
 * `headerBuf` is the file prefix containing EBML header + Segment Info +
 * Tracks (the same snapshot the MKV cluster-seek splicer already caches).
 * Returns null when the container is not a parseable MKV header, the Tracks
 * element is truncated, or the file has fewer than two audio tracks.
 */
export function buildMkvAudioTrackPatch(
  headerBuf: Buffer,
  keepAudioIndex: number
): BytePatch | null {
  try {
    if (headerBuf.length < 16) return null;
    const TRACKS_ID = [0x16, 0x54, 0xae, 0x6b];
    const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67];
    const TRACK_ENTRY_ID = 0xae;
    const TRACK_TYPE_ID = 0x83;

    type Span = { start: number; bodyStart: number; end: number };
    const holder: Span[] = [];
    // Like iterEbmlChildren, but reports the ELEMENT start (ID byte) too —
    // the patch must cover the whole child element, not just its body.
    const iterElems = (
      start: number,
      end: number,
      cb: (id: number, elemStart: number, bodyStart: number, bodyLen: number) => void
    ): void => {
      let pos = start;
      while (pos < end) {
        const id = readEbmlId(headerBuf, pos);
        if (!id) return;
        const size = readVint(headerBuf, pos + id.length);
        if (!size) return;
        const bodyStart = pos + id.length + size.length;
        const bodyLen = size.unknown ? end - bodyStart : size.value;
        if (bodyStart > end) return;
        cb(id.id, pos, bodyStart, Math.min(bodyLen, end - bodyStart));
        if (size.unknown) return;
        pos = bodyStart + bodyLen;
      }
    };

    iterElems(0, headerBuf.length, (topId, topStart, topBodyStart, topBodyLen) => {
      if (holder.length > 0) return;
      if (idMatches(topId, TRACKS_ID)) {
        holder.push({ start: topStart, bodyStart: topBodyStart, end: topBodyStart + topBodyLen });
      } else if (idMatches(topId, SEGMENT_ID)) {
        iterElems(topBodyStart, topBodyStart + topBodyLen, (segId, segStart, segBodyStart, segBodyLen) => {
          if (holder.length === 0 && idMatches(segId, TRACKS_ID)) {
            holder.push({ start: segStart, bodyStart: segBodyStart, end: segBodyStart + segBodyLen });
          }
        });
      }
    });
    const span = holder[0] ?? null;
    if (!span) return null;

    type Entry = { start: number; end: number; audio: boolean };
    const entries: Entry[] = [];
    iterElems(span.bodyStart, span.end, (entryId, elemStart, bodyStart, bodyLen) => {
      const elemEnd = Math.min(bodyStart + bodyLen, span.end);
      let audio = false;
      if (entryId === TRACK_ENTRY_ID) {
        iterElems(bodyStart, elemEnd, (childId, _cStart, childBodyStart, childBodyLen) => {
          if (childId === TRACK_TYPE_ID && childBodyLen >= 1 && childBodyLen <= 2) {
            audio = readUint(headerBuf, childBodyStart, childBodyLen) === 2;
          }
        });
      }
      entries.push({ start: elemStart, end: elemEnd, audio });
    });

    const audioEntries = entries.filter((e) => e.audio);
    if (audioEntries.length < 2) return null; // nothing to switch
    if (!Number.isInteger(keepAudioIndex) || keepAudioIndex < 0 || keepAudioIndex >= audioEntries.length) {
      return null;
    }
    const keep = audioEntries[keepAudioIndex];

    const parts: Buffer[] = [];
    for (const e of entries) {
      if (e.audio && e !== keep) {
        const voidEl = buildVoid(e.end - e.start);
        if (!voidEl || voidEl.length !== e.end - e.start) return null;
        parts.push(voidEl);
      } else {
        parts.push(Buffer.from(headerBuf.subarray(e.start, e.end)));
      }
    }
    // Trailing bytes after the last child (defensive; normally empty).
    const lastEnd = entries.length > 0 ? entries[entries.length - 1].end : span.bodyStart;
    if (lastEnd < span.end) {
      parts.push(Buffer.from(headerBuf.subarray(lastEnd, span.end)));
    }

    const head = Buffer.from(headerBuf.subarray(span.start, span.bodyStart));
    const bytes = Buffer.concat([head, ...parts]);
    if (bytes.length !== span.end - span.start) return null;
    return { start: span.start, end: span.end, bytes };
  } catch {
    return null;
  }
}
