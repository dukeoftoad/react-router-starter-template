import { describe, expect, it } from "vitest";
import {
  pendingSelectionToken,
  signSelection,
  verifySelection,
} from "@/lib/telegram/bot-search";

const payload = {
  bot: "TBFilesRobot",
  messageId: 1512,
  action: "callback" as const,
  data: "cXVlcnlfaWQ9NDI=",
  label: "[827.85 MB] | Dune 2021 BluRay 720p",
  sizeBytes: 868_058_622,
};

describe("pending selection tokens", () => {
  it("round-trips a fresh signed token through verify", () => {
    const token = signSelection(payload);
    const verified = verifySelection(token);
    expect(verified).not.toBeNull();
    expect(verified?.bot).toBe("TBFilesRobot");
    expect(verified?.messageId).toBe(1512);
    expect(verified?.since).toBeUndefined();
  });

  it("stamps since on the first pending re-sign and preserves it afterwards", () => {
    const token = signSelection(payload);
    const first = verifySelection(pendingSelectionToken(token)!);
    expect(first?.since).toBeGreaterThan(0);

    // A second pending round must keep the ORIGINAL attempt time — that is
    // what makes files delivered by earlier attempts count as the answer.
    const secondToken = pendingSelectionToken(pendingSelectionToken(token)!);
    const second = verifySelection(secondToken!);
    expect(second?.since).toBe(first?.since);
  });

  it("rejects tampered and garbage tokens", () => {
    expect(pendingSelectionToken("not-a-token")).toBeNull();
    const token = signSelection(payload);
    expect(verifySelection(token.slice(0, -4) + "AAAA")).toBeNull();
  });
});
