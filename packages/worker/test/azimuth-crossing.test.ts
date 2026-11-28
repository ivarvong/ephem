// /v1/crossing?azimuth= (issue #2): from a fixed spot, every instant the Sun or Moon is on a given azimuth, without a
// synthetic target and without a standing-point track; with horizon, only the instants it is up, plus the rise / set azimuth
// arcs so "never from here" is distinguishable from "not in this window".
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { azimuthArc, direct } from "@ephem/core"
import { makeHandler } from "../src/app.ts"
import { direct as directBlocks, makeBlocks } from "../src/blocks.ts"

const FIX = resolve(__dirname, "../../core/test/fixtures/blocks") // 5440–5454 cover 2026-08 .. 2027-12
const handler = makeHandler(
  makeBlocks(
    directBlocks(async (first) => {
      const b = readFileSync(`${FIX}/${first}.bin`)
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
    }),
  ),
)
const call = async (p: string) => {
  const r = await handler(new Request("http://x" + p))
  const text = await r.text()
  return { status: r.status, bytes: new TextEncoder().encode(text).length, body: JSON.parse(text) as any }
}
const ok = async (p: string) => {
  const r = await call(p)
  if (r.status !== 200) throw new Error(`${p}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`)
  return r
}
// The issue's reproducer: Brooklyn Bridge Park, bearing 25.5° true, the Moon, 30 days.
const BBP = "lat=40.70&lon=-74.00",
  WIN = "start=2026-11-21T00:00:00Z&end=2026-12-21T00:00:00Z"

describe("crossing?azimuth=", () => {
  it("the reproducer: every instant on 25.5°, no track, under 20 KB; with horizon none are above it, and the range says why", async () => {
    const all = await ok(`/v1/crossing?body=moon&${BBP}&azimuth=25.5&${WIN}`)
    expect(all.body.crossings.length).toBe(29) // the alignment workaround's 29 passes
    expect(all.bytes).toBeLessThan(20_000)
    expect(all.body).not.toHaveProperty("track")
    for (const c of all.body.crossings) {
      expect(Math.abs(c.azimuth - 25.5)).toBeLessThan(1e-6)
      expect(Object.keys(c)).toEqual(["time", "direction", "azimuth", "altitude", "altitudeRate", "apparentAltitude"])
    }
    expect(all.body.conventions.altitudeType).toBe("azimuth")
    expect(all.body).not.toHaveProperty("azimuthRange")

    const up = await ok(`/v1/crossing?body=moon&${BBP}&azimuth=25.5&horizon=sea&aim=upper&${WIN}`)
    expect(up.body.crossings).toEqual([])
    const { rise, set, horizon } = up.body.azimuthRange
    expect(horizon).toBe(0) // the eye at sea level: no dip
    // the issue's numbers, from /v1/crossing at upper limb, apparent altitude 0
    expect(rise.from).toBeCloseTo(52.48, 2)
    expect(rise.to).toBeCloseTo(127.76, 2)
    expect(set.from).toBeGreaterThan(180)
    expect(25.5 < rise.from || 25.5 > rise.to).toBe(true) // never rises on 25.5°: "never from here", not "not this window"
  })

  it("azimuth 90°: every instant equals /v1/alignment's fixed-spot pass for a target due east (≤ 0.5 s, the event bar)", async () => {
    const t = direct(40.7, -74.0, 90, 10_000) // a target 10 km due east along the geodesic
    const al = await ok(
      `/v1/alignment?body=moon&targetLat=${t.lat}&targetLon=${t.lon}&targetHeight=0&targetHeightRef=msl&${BBP}&${WIN}&stepSeconds=1296`,
    )
    expect(Math.abs(al.body.fromObserver.azimuthToTarget - 90)).toBeLessThan(1e-9)
    const passes = al.body.fromObserver.passes as Array<{ time: string }>
    const az = await ok(`/v1/crossing?body=moon&${BBP}&azimuth=90&${WIN}`)
    expect(passes.length).toBeGreaterThan(20)
    expect(az.body.crossings.length).toBe(passes.length)
    az.body.crossings.forEach((c: { time: string }, i: number) =>
      expect(Math.abs(Date.parse(c.time) - Date.parse(passes[i]!.time)) / 1000).toBeLessThanOrEqual(0.5),
    )
  })

  it("a year in one request with default parameters; rows rise / set by the altitude's sign; filters compose", async () => {
    const y = await ok(
      `/v1/crossing?body=moon&${BBP}&azimuth=90&horizon=sea&start=2026-11-21T00:00:00Z&end=2027-11-22T00:00:00Z`,
    )
    expect(y.body.crossings.length).toBeGreaterThan(150)
    for (const c of y.body.crossings) {
      expect(c.apparentAltitude).toBeGreaterThanOrEqual(y.body.azimuthRange.horizon)
      expect(c.direction).toBe(c.altitudeRate >= 0 ? "rise" : "set")
    }
    // due east and up, the Moon is always rising there; due west and up, always setting
    expect(y.body.crossings.every((c: any) => c.direction === "rise")).toBe(true)
    const west = `/v1/crossing?body=moon&${BBP}&azimuth=270&horizon=sea&start=2026-11-21T00:00:00Z&end=2027-11-22T00:00:00Z`
    expect((await ok(west + "&direction=rise")).body.crossings).toEqual([])
    const sets = await ok(west + "&direction=set")
    expect(sets.body.crossings.length).toBeGreaterThan(150)
    expect(sets.body.crossings.every((c: any) => c.direction === "set")).toBe(true)
    const mag = await ok(`/v1/crossing?body=sun&${BBP}&azimuth=200&horizon=sea&azimuthRef=magnetic&${WIN}`)
    expect(mag.body.crossings.length).toBe(30) // early afternoon, every day
    for (const c of mag.body.crossings) expect(c).toHaveProperty("azimuthMagnetic")
  }, 60_000)

  it("errors name what goes with what", async () => {
    const e = async (q: string) => {
      const r = await call(`/v1/crossing?body=moon&${BBP}&${WIN}&${q}`)
      expect(r.status, q).toBe(400)
      return r.body.message as string
    }
    expect(await e("azimuth=25.5&altitude=0")).toMatch(/exactly one/)
    expect(await e("altitude=0&horizon=sea")).toMatch(/horizon goes with azimuth/)
    expect(await e("azimuth=25.5&altitudeType=apparent")).toMatch(/altitudeType goes with altitude/)
    expect((await call(`/v1/crossing?body=moon&${BBP}&${WIN}&azimuth=360`)).status).toBe(400)
  })

  it("azimuthArc: the smallest arc holding every azimuth, across north too", () => {
    expect(azimuthArc([])).toBeNull()
    expect(azimuthArc([60, 120, 90])).toEqual({ from: 60, to: 120, count: 3 })
    expect(azimuthArc([350, 10, 0, 355])).toEqual({ from: 350, to: 10, count: 4 })
  })
})
