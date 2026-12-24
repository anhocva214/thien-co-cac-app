import { describe, expect, it } from "vitest";
import { editedLabel } from "../src/notes";

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();

describe("editedLabel", () => {
  const now = at(2026, 1, 1, 8, 30);
  it("gives the time for today, midnight included", () => {
    expect(editedLabel(at(2026, 1, 1, 0, 0), now)).toBe("Hôm nay, 00:00");
    expect(editedLabel(at(2026, 1, 1, 8, 5), now)).toBe("Hôm nay, 08:05");
  });
  it("says yesterday by the calendar, not by 24 hours, across a year too", () => {
    expect(editedLabel(at(2025, 12, 31, 23, 59), now)).toBe("Hôm qua");
    expect(editedLabel(at(2025, 12, 31, 0, 1), now)).toBe("Hôm qua");
  });
  it("gives the day, with the year when it is another one", () => {
    expect(editedLabel(at(2025, 12, 30), now)).toBe("30 thg 12, 2025");
    expect(editedLabel(at(2026, 12, 23), at(2026, 12, 25))).toBe("23 thg 12");
  });
  it("gives the day for a time ahead of this machine's clock", () => {
    expect(editedLabel(at(2026, 1, 3), now)).toBe("3 thg 1");
  });
});
