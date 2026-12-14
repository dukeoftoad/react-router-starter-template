import { describe, it, expect } from "vitest";
import { parseFileName, titleMatchScore, yearBonus } from "@/lib/normalize";

describe("parseFileName", () => {
  it("parses a classic dotted release name", () => {
    const p = parseFileName("The.Matrix.1999.2160p.UHD.BluRay.x265.10bit.HDR.mkv");
    expect(p.title).toBe("The Matrix");
    expect(p.year).toBe(1999);
    expect(p.quality).toBe("4K UHD");
    expect(p.height).toBe(2160);
    expect(p.codec).toBe("HEVC");
  });

  it("parses spaced web-dl names", () => {
    const p = parseFileName("Dune Part Two 2024 1080p WEB-DL x264 AAC.mp4");
    expect(p.title.toLowerCase()).toContain("dune part two");
    expect(p.year).toBe(2024);
    expect(p.quality).toBe("1080p");
    expect(p.codec).toBe("H.264");
  });

  it("does not mistake DS4K release text for a 4K resolution", () => {
    const p = parseFileName("Scene 2026 Tamil Telugu 1080p DS4K NF WEBRip HEVC 10bit DDP 5.mkv");
    expect(p.quality).toBe("1080p");
    expect(p.height).toBe(1080);
  });

  it("extracts 4k markers without the p suffix", () => {
    const p = parseFileName("Interstellar.2014.4K.REMASTERED.BRRemux.mp4");
    expect(p.quality).toBe("4K UHD");
    expect(p.height).toBe(2160);
    expect(p.year).toBe(2014);
    // "REMASTERED" is stripped as noise
    expect(p.title.toLowerCase()).not.toContain("remastered");
  });

  it("handles bracketed tags", () => {
    const p = parseFileName("[Group] Movie Name (2010) [1080p] [x265].mkv");
    expect(p.title.toLowerCase()).toContain("movie name");
    expect(p.year).toBe(2010);
    expect(p.quality).toBe("1080p");
    expect(p.codec).toBe("HEVC");
  });

  it("defaults gracefully on clean titles", () => {
    const p = parseFileName("Big Buck Bunny.mp4");
    expect(p.title).toBe("Big Buck Bunny");
    expect(p.year).toBeNull();
    expect(p.quality).toBe("SD");
    expect(p.codec).toBeNull();
  });

  it("detects 720p", () => {
    const p = parseFileName("Sintel (2010) 720p.mkv");
    expect(p.quality).toBe("720p");
    expect(p.height).toBe(720);
  });

  it("does not treat runtimes or hashes as years", () => {
    const p = parseFileName("movie 4k 1080p.mp4");
    expect(p.year).toBeNull();
  });
});

describe("titleMatchScore", () => {
  it("scores 1 for exact matches", () => {
    expect(titleMatchScore("The Matrix", "The Matrix")).toBe(1);
  });

  it("is case/punctuation insensitive", () => {
    expect(titleMatchScore("the.matrix", "The Matrix")).toBe(1);
  });

  it("tolerates extra words in the filename", () => {
    const score = titleMatchScore("Dune Part Two 2024 1080p", "Dune: Part Two");
    expect(score).toBeGreaterThan(0.8);
  });

  it("scores low for unrelated titles", () => {
    expect(titleMatchScore("Fast and Furious 9", "The Matrix")).toBeLessThan(0.3);
  });

  it("handles fuzzy singular/plural forms", () => {
    const score = titleMatchScore("Toy Stories 1995", "Toy Story");
    expect(score).toBeGreaterThan(0.5);
  });
});

describe("yearBonus", () => {
  it("rewards exact year matches", () => {
    expect(yearBonus(1999, 1999)).toBe(0.2);
    expect(yearBonus(2000, 1999)).toBe(0.05);
    expect(yearBonus(2015, 1999)).toBe(-0.5);
    expect(yearBonus(null, 1999)).toBe(0);
  });
});
