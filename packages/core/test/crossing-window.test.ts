// /v1/crossing's year window (issue #4): one 366-day request is the concatenation of short ones, and precision=compact is the
// full answer rounded, nothing else.
import { describe, expect, it } from "vitest"
import { COMPACT_PRECISION, compactCrossing, crossingRequest, crossingWindow } from "../src/sky.ts"
import { crossingGrid, looker } from "../src/day.ts"
import { bodySsb, moonSsb, sunSsb } from "../src/ephemeris.ts"
import { diskBlocks } from "./helpers/blocks.ts"

const DAY = 86_400_000,
  S = Date.parse("2026-11-21T00:00:00Z")
const BBP = { lat: 40.7, lon: -74, body: "moon", altitude: 0, altitudeType: "apparent", aim: "upper" } as const
const run = (startMs: number, endMs: number, extra: object = {}) => {
  const r = crossingRequest(diskBlocks, { ...BBP, startMs, endMs, ...extra })
  if (!("ok" in r)) throw new Error(r.error)
  return r.ok
}

describe("crossing: a year in one request", () => {
  it("the window cap is 366 days; the message names it", () => {
    const iso = (ms: number) => new Date(ms).toISOString()
    expect(crossingWindow({ start: iso(S), end: iso(S + 366 * DAY) })).toEqual({
      ok: { startMs: S, endMs: S + 366 * DAY },
    })
    const over = crossingWindow({ start: iso(S), end: iso(S + 366 * DAY + 1000) })
    expect("error" in over && over.error).toBe("start…end spans 366.0 days; at most 366 days per request")
  })

  it("366 days equals thirteen ≤ 31-day windows over the same span: same times, same order, nothing doubled at a seam", () => {
    const year = run(S, S + 366 * DAY).crossings
    const seams = [...Array.from({ length: 13 }, (_, i) => S + i * 30 * DAY), S + 366 * DAY]
    const parts = seams.slice(0, -1).flatMap((a, i) => run(a, seams[i + 1]!).crossings)
    expect(seams.length - 1).toBe(13)
    expect(year.length).toBeGreaterThan(700)
    expect(year).toEqual(parts)
    const t = year.map((c) => Date.parse(c.time))
    t.slice(1).forEach((x, i) => expect(x).toBeGreaterThan(t[i]!))
  }, 60_000)
})

describe("crossing: precision=compact", () => {
  const w = [S, S + 30 * DAY] as const
  it("each row is the full row rounded (time to the second, angles to 0.001°), with the rule in conventions", () => {
    for (const extra of [
      {},
      { include: new Set(["sun", "phase"] as const) },
      { aim: "litCentroid", altitudeType: "true" },
    ]) {
      const full = run(...w, extra),
        compact = run(...w, { ...extra, precision: "compact" })
      expect(full.conventions).not.toHaveProperty("precision")
      expect(compact.conventions.precision).toBe(COMPACT_PRECISION)
      expect({ ...compact.conventions, precision: undefined }).toEqual({ ...full.conventions, precision: undefined })
      expect(compact.crossings.length).toBe(full.crossings.length)
      compact.crossings.forEach((c, i) => {
        const f = full.crossings[i]!
        expect(c).toEqual(compactCrossing(f))
        expect(Object.keys(c)).toEqual(Object.keys(f))
        expect(c.time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
        expect(Math.abs(Date.parse(c.time) - Date.parse(f.time))).toBeLessThanOrEqual(500)
        expect(Math.abs(c.altitude - f.altitude)).toBeLessThanOrEqual(0.0005)
        const dAz = Math.abs(c.azimuth - f.azimuth)
        expect(Math.min(dAz, 360 - dAz)).toBeLessThanOrEqual(0.0005)
        expect(c.azimuth).toBeGreaterThanOrEqual(0)
        expect(c.azimuth).toBeLessThan(360)
        expect(Math.abs(c.altitudeRate - f.altitudeRate)).toBeLessThanOrEqual(0.000005)
        for (const v of [c.azimuth, c.altitude]) expect(String(v).split(".")[1]?.length ?? 0).toBeLessThanOrEqual(3)
      })
    }
  })
  it("full is the default: no precision and precision=full give the same answer", () => {
    expect(run(...w, { precision: "full" })).toEqual(run(...w))
  })
  it("rounding wraps 359.9996° to 0 and keeps a null aimAngle null", () => {
    const row = { time: "2026-11-21T08:15:12.500Z", azimuth: 359.9996, altitude: -0.00001, altitudeRate: 0.123456789 }
    expect(compactCrossing(row)).toEqual({
      time: "2026-11-21T08:15:13Z",
      azimuth: 0,
      altitude: -0,
      altitudeRate: 0.12346,
    })
    expect(compactCrossing({ ...row, aimOffset: 0.2666666, aimAngle: null })).toMatchObject({
      aimOffset: 0.267,
      aimAngle: null,
    })
  })
})

describe("crossing: a grid looker", () => {
  it("returns the looks a plain looker computes, on the grid and off it, in any order", () => {
    const geo = { lat: 40.7, lon: -74, height: 10 },
      g = crossingGrid(S, S + 2 * DAY)
    const plain = looker(diskBlocks, geo, 0),
      gridded = looker(diskBlocks, geo, 0, g)
    const ts = [...Array.from({ length: 600 }, (_, i) => S + i * 300_000), S + 2 * DAY, S + 1234.5, S + 7 * 300_000 + 1]
    for (const pass of [0, 1])
      for (const t of pass ? ts.toReversed() : ts)
        for (const body of ["sun", "moon"] as const) expect(gridded(body, t)).toEqual(plain(body, t))
  })
})

describe("the light-time loop's position path", () => {
  it("bodySsb is bit-identical to sunSsb / moonSsb(…, false).pos (no allocation, same operations)", () => {
    for (let i = 0; i < 2000; i++) {
      const jd = 2461365.5 + (i * 366) / 2000 + i * 1e-7
      expect(bodySsb(diskBlocks, "sun", jd)).toEqual(sunSsb(diskBlocks, jd, false).pos)
      expect(bodySsb(diskBlocks, "moon", jd)).toEqual(moonSsb(diskBlocks, jd, false).pos)
      expect(bodySsb(diskBlocks, "moon", jd)).toEqual(moonSsb(diskBlocks, jd).pos)
    }
  })
})
