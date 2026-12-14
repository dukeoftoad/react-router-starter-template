/**
 * Release-filename parsing: extracts a clean title, year, quality and codec
 * from names like "The.Matrix.1999.2160p.UHD.BluRay.x265.10bit.HDR.mkv".
 * Also scores how well a parsed filename matches a movie title.
 */

export interface ParsedFile {
  title: string;
  year: number | null;
  quality: string;
  codec: string | null;
  height: number;
}

const CODEC_PATTERNS: [RegExp, string][] = [
  [/x265|hevc|h\.?265/i, "HEVC"],
  [/x264|h\.?264|avc/i, "H.264"],
  [/av1/i, "AV1"],
  [/vp9/i, "VP9"],
  [/mpeg-?2/i, "MPEG-2"],
];

const NOISE_WORDS = new Set([
  "bluray", "blu-ray", "brrip", "bdrip", "webrip", "web-dl", "web", "webdl",
  "hdrip", "hdtv", "dvdrip", "dvd", "remux", "proper", "repack", "extended",
  "unrated", "remastered", "imax", "10bit", "8bit", "hdr", "hdr10", "dv",
  "dolby", "vision", "atmos", "aac", "aac2", "aac5", "dts", "dtshd", "ddp",
  "dd", "ac3", "eac3", "5", "1", "7", "truehd", "multi", "dual", "audio",
  "subs", "subbed", "hq", "dtsh", "ma", "aac7", "sdr", "60fps", "30fps",
  "fansub", "edac", "flac", "opus", "ita", "eng", "hindi", "tamil", "telugu",
]);

export function parseFileName(name: string): ParsedFile {
  const withoutExt = name.replace(/\.[a-z0-9]{1,5}$/i, "");
  const spaced = withoutExt
    .replace(/[\[\](){}]/g, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Quality / resolution
  let quality = "SD";
  let height = 0;
  if (/(?:\b2160p?\b|\b4k\b|\buhd\b)/i.test(spaced)) {
    quality = "4K UHD";
    height = 2160;
  } else if (/(1440)/i.test(spaced)) {
    quality = "1440p";
    height = 1440;
  } else if (/(1080)/i.test(spaced)) {
    quality = "1080p";
    height = 1080;
  } else if (/(720)/i.test(spaced)) {
    quality = "720p";
    height = 720;
  } else if (/(480|576)/i.test(spaced)) {
    quality = "SD";
    height = 480;
  }

  // Codec
  let codec: string | null = null;
  for (const [re, label] of CODEC_PATTERNS) {
    if (re.test(spaced)) {
      codec = label;
      break;
    }
  }

  // Year: first standalone 1900-2099 token
  const yearMatch = spaced.match(/\b(19[3-9]\d|20[0-4]\d)\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;

  // Title: everything before the year, minus release noise words
  const beforeYear = yearMatch
    ? spaced.slice(0, yearMatch.index ?? spaced.length)
    : spaced;
  const tokens = beforeYear
    .split(" ")
    .filter((t) => t.length > 0)
    .filter((t, i) => !(i > 0 && NOISE_WORDS.has(t.toLowerCase())))
    .filter((t) => !/^\d{3,4}p$/i.test(t));
  const title = tokens.join(" ").trim();

  return { title: title || spaced, year, quality, codec, height };
}

const STOPWORDS = new Set(["the", "a", "an", "of", "and", "to", "in", "on"]);

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Naive English stemmer: stories->story, files->file, watches->watch. */
function stem(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (t.length > 3 && t.endsWith("es")) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s")) return t.slice(0, -1);
  return t;
}

/**
 * 0..1 — how well the file title matches the movie title.
 * 1 = every significant movie word appears in the filename title.
 */
export function titleMatchScore(fileTitle: string, movieTitle: string): number {
  const movieTokens = tokenize(movieTitle);
  const fileTokens = new Set(tokenize(fileTitle).map(stem));
  if (movieTokens.length === 0 || fileTokens.size === 0) return 0;
  let matched = 0;
  for (const t of movieTokens) {
    const ts = stem(t);
    if (fileTokens.has(ts)) {
      matched++;
    } else if (
      // allow simple prefix matches (e.g. "matrix"~"matrix4")
      [...fileTokens].some((f) => f.startsWith(ts) || ts.startsWith(f))
    ) {
      matched += 0.7;
    }
  }
  return matched / movieTokens.length;
}

export function yearBonus(fileYear: number | null, movieYear: number | null): number {
  if (movieYear == null || fileYear == null) return 0;
  if (fileYear === movieYear) return 0.2;
  if (Math.abs(fileYear - movieYear) <= 1) return 0.05;
  return -0.5;
}
