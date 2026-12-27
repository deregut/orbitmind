import { describe, it, expect } from "vitest";
import { parseCron, nextCronRun, computeNextRun, zonedToUtc, wallClock } from "../src/scheduler/cron";

const iso = (d: Date) => d.toISOString();

describe("cron parsing", () => {
  it("uses standard Sunday=0 day-of-week (and 7 = Sunday)", () => {
    expect(parseCron("0 9 * * 1").dow).toEqual([1]);
    expect(parseCron("0 9 * * 7").dow).toEqual([0]);
    expect(parseCron("0 9 * * MON-FRI").dow).toEqual([1, 2, 3, 4, 5]);
  });
  it("supports n/step as 'from n'", () => {
    expect(parseCron("5/15 * * * *").minute).toEqual([5, 20, 35, 50]);
  });
  it("rejects out-of-range values", () => {
    expect(() => parseCron("60 * * * *")).toThrow();
    expect(() => parseCron("* * * * 8")).toThrow();
  });
});

describe("next run", () => {
  it("fires Monday 09:00 on a Monday (not Tuesday)", () => {
    // 2026-12-25 is a Friday.
    const next = nextCronRun(parseCron("0 9 * * 1"), new Date("2026-12-25T12:00:00Z"), "UTC");
    expect(iso(next)).toBe("2026-12-28T09:00:00.000Z");
    expect(next.getUTCDay()).toBe(1);
  });
  it("uses the zone's local weekday, not UTC's", () => {
    // Monday 08:00 in Tokyo is Sunday 23:00 UTC.
    const next = nextCronRun(parseCron("0 8 * * 1"), new Date("2026-12-25T00:00:00Z"), "Asia/Tokyo");
    expect(iso(next)).toBe("2026-12-27T23:00:00.000Z");
  });
  it("ORs day-of-month and day-of-week when both are restricted", () => {
    const next = nextCronRun(parseCron("0 0 1 * 1"), new Date("2026-12-25T12:00:00Z"), "UTC");
    expect(iso(next)).toBe("2026-12-28T00:00:00.000Z"); // Monday comes before Jan 1
  });
  it("finds weekly runs more than 3 days ahead", () => {
    const next = computeNextRun({ type: "weekly", spec: "4 10:30", timezone: "UTC" }, new Date("2026-12-25T12:00:00Z"));
    expect(iso(next!)).toBe("2026-12-31T10:30:00.000Z");
  });
  it("handles daily in a DST zone across spring-forward", () => {
    // US DST starts 2027-03-14; 02:30 does not exist that day → 03:30 PDT.
    const next = computeNextRun({ type: "daily", spec: "02:30", timezone: "America/Los_Angeles" }, new Date("2027-03-14T08:00:00Z"));
    const w = wallClock(next!.getTime(), "America/Los_Angeles");
    expect([w.mo, w.d, w.h, w.mi]).toEqual([3, 14, 3, 30]);
  });
  it("runs once at the earlier instant during fall-back", () => {
    const t = zonedToUtc(2027, 11, 7, 1, 30, "America/Los_Angeles");
    expect(iso(new Date(t))).toBe("2027-11-07T08:30:00.000Z"); // 01:30 PDT
  });
  it("computes quickly for sparse schedules", () => {
    const start = Date.now();
    computeNextRun({ type: "cron", spec: "0 0 29 2 *", timezone: "Europe/Berlin" }, new Date("2026-12-25T00:00:00Z"));
    expect(Date.now() - start).toBeLessThan(500);
  });
  it("validates intervals and once schedules", () => {
    expect(() => computeNextRun({ type: "interval", spec: "5" })).toThrow(/60 seconds/);
    expect(computeNextRun({ type: "interval", spec: "30m" }, new Date("2026-01-01T00:00:00Z"))!.toISOString()).toBe("2026-01-01T00:30:00.000Z");
    expect(computeNextRun({ type: "once", spec: "2027-01-01T00:00:00Z", lastRun: new Date() })).toBeNull();
    expect(() => computeNextRun({ type: "daily", spec: "25:00" })).toThrow();
    expect(() => computeNextRun({ type: "daily", spec: "09:00", timezone: "Mars/Base" })).toThrow(/time zone/);
  });
});
