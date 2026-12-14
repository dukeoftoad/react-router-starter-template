import { describe, it, expect } from "vitest";
import { nextBox, nearestBox, type Box } from "@/lib/tv/geometry";

const box = (x: number, y: number, w = 100, h = 60): Box => ({ x, y, w, h });

describe("nextBox — horizontal rows", () => {
  it("moves right to the adjacent card", () => {
    const cur = box(0, 0);
    const cards = [box(0, 0), box(120, 0), box(240, 0)];
    expect(nextBox(cur, cards, "right")).toBe(1);
  });

  it("moves left to the previous card", () => {
    const cur = box(240, 0);
    const cards = [box(0, 0), box(120, 0), box(240, 0)];
    expect(nextBox(cur, cards, "left")).toBe(1);
  });

  it("returns null at the row edge", () => {
    const cur = box(240, 0);
    const cards = [box(0, 0), box(120, 0), box(240, 0)];
    expect(nextBox(cur, cards, "right")).toBeNull();
  });

  it("prefers same-row cards over cards in other rows", () => {
    const cur = box(120, 0);
    const cards = [box(0, 0), box(120, 0), box(240, 0), box(240, 400), box(400, 400)];
    expect(nextBox(cur, cards, "right")).toBe(2);
  });
});

describe("nextBox — vertical row stacks", () => {
  it("moves down into the next row's nearest card", () => {
    const cur = box(120, 0);
    const cards = [box(0, 0), box(120, 0), box(100, 300), box(240, 300)];
    expect(nextBox(cur, cards, "down")).toBe(2);
  });

  it("moves up", () => {
    const cur = box(240, 300);
    const cards = [box(0, 0), box(120, 0), box(100, 300), box(240, 300)];
    expect(nextBox(cur, cards, "up")).toBe(1);
  });

  it("returns null above the top row", () => {
    const cur = box(0, 0);
    const cards = [box(0, 0), box(120, 300)];
    expect(nextBox(cur, cards, "up")).toBeNull();
  });
});

describe("nextBox — grids", () => {
  const grid: Box[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      grid.push(box(c * 120, r * 100));
    }
  }

  it("moves horizontally inside a grid row", () => {
    expect(nextBox(grid[1], grid, "right")).toBe(2);
    expect(nextBox(grid[2], grid, "right")).toBe(3);
    expect(nextBox(grid[3], grid, "right")).toBeNull();
  });

  it("moves vertically between grid rows, keeping the column", () => {
    expect(nextBox(grid[0], grid, "down")).toBe(4);
    expect(nextBox(grid[5], grid, "up")).toBe(1);
    expect(nextBox(grid[5], grid, "down")).toBe(9);
  });
});

describe("nearestBox", () => {
  it("finds the closest element to a point", () => {
    const cards = [box(0, 0), box(500, 0), box(0, 500), box(500, 500)];
    expect(nearestBox({ x: 540, y: 30 }, cards)).toBe(1);
    expect(nearestBox({ x: 560, y: 560 }, cards)).toBe(3);
  });
});
