// azimuthRef=magnetic (issue #3): every azimuth gets azimuthMagnetic = azimuth − /v1/magnetic's declination for the same
// place and time, wrapped to [0, 360); null in a compass blackout; without the option nothing changes. Through the real
// handler, so the comparison is against /v1/magnetic's own answer, not a re-derivation of it.
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { makeHandler } from "../src/app.ts"
import { direct, makeBlocks } from "../src/blocks.ts"

const FIX = resolve(__dirname, "../../core/test/fixtures/blocks") // 5440–5454 cover 2026-08 .. 2027-12
const handler = makeHandler(
  makeBlocks(
    direct(async (first) => {
      const b = readFileSync(`${FIX}/${first}.bin`)
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
    }),
  ),
)
const get = async (p: string) => {
  const r = await handler(new Request("http://x" + p))
  const text = await r.text()
  if (r.status !== 200) throw new Error(`${p}: ${r.status} ${text.slice(0, 300)}`)
  return { text, body: JSON.parse(text) as any }
}
const declination = async (lat: number, lon: number, time: string, height?: { h: number; ref: string }) =>
  (
    await get(
      `/v1/magnetic?lat=${lat}&lon=${lon}&time=${time}${height ? `&height=${height.h}&heightRef=${height.ref}` : ""}`,
    )
  ).body.magnetic as { declination: number; compass: string }
const wrap = (x: number) => ((x % 360) + 360) % 360
/** |a − b| on the circle, degrees */
const circ = (a: number, b: number) => {
  const d = Math.abs(wrap(a) - wrap(b))
  return Math.min(d, 360 - d)
}
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z")
const T0 = Date.parse("2026-08-20T00:00:00Z"),
  T1 = Date.parse("2027-11-20T00:00:00Z")

describe("azimuthRef=magnetic", () => {
  it("property: position's azimuthMagnetic = azimuth − /v1/magnetic's declination, same place and time, to 1e-9°", async () => {
    let compared = 0
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: -84, max: 84, noNaN: true }), // a blackout draw is checked as null
        fc.double({ min: -180, max: 179.999, noNaN: true }),
        fc.integer({ min: T0 / 1000, max: T1 / 1000 }),
        fc.option(fc.record({ h: fc.integer({ min: -50, max: 3000 }), ref: fc.constantFrom("ellipsoid", "msl") })),
        async (lat, lon, s, height) => {
          const la = +lat.toFixed(6),
            lo = +lon.toFixed(6),
            t = iso(s * 1000),
            hq = height ? `&height=${height.h}&heightRef=${height.ref}` : ""
          const p = (await get(`/v1/position?lat=${la}&lon=${lo}&time=${t}${hq}&azimuthRef=magnetic`)).body
          const m = await declination(la, lo, t, height ?? undefined)
          for (const b of [p.sun, p.moon]) {
            if (m.compass === "blackout") expect(b.azimuthMagnetic).toBeNull()
            else {
              compared++
              expect(b.azimuthMagnetic).toBeGreaterThanOrEqual(0)
              expect(b.azimuthMagnetic).toBeLessThan(360)
              expect(circ(b.azimuthMagnetic, b.azimuth - m.declination)).toBeLessThanOrEqual(1e-9)
            }
          }
          expect(p.conventions.azimuthRef).toMatch(/^azimuthRef=magnetic: /)
        },
      ),
      { numRuns: 60, seed: 3 },
    )
    expect(compared).toBeGreaterThanOrEqual(100) // 60 draws × sun and moon, minus any blackout draw
  }, 60_000)

  it("track, crossing and alignment use each row's own instant (and standing point)", async () => {
    const at = "lat=40.70&lon=-74.00"
    const tr = (
      await get(
        `/v1/track?${at}&start=2026-11-21T00:00:00Z&end=2026-11-28T00:00:00Z&stepSeconds=3600&azimuthRef=magnetic`,
      )
    ).body
    expect(Object.keys(tr.sun).slice(0, 2)).toEqual(["azimuth", "azimuthMagnetic"])
    for (const i of [0, 80, tr.count - 1]) {
      const m = await declination(40.7, -74, iso(Date.parse(tr.start) + i * 3600_000))
      expect(circ(tr.moon.azimuthMagnetic[i], tr.moon.azimuth[i] - m.declination)).toBeLessThanOrEqual(1e-9)
    }
    const cr = (
      await get(
        `/v1/crossing?${at}&body=moon&altitude=0&altitudeType=apparent&aim=upper&include=sun&start=2026-11-21T00:00:00Z&end=2026-12-21T00:00:00Z&azimuthRef=magnetic`,
      )
    ).body
    for (const c of [cr.crossings[0], cr.crossings.at(-1)]) {
      const m = await declination(40.7, -74, c.time)
      expect(circ(c.azimuthMagnetic, c.azimuth - m.declination)).toBeLessThanOrEqual(1e-9)
      expect(circ(c.sun.azimuthMagnetic, c.sun.azimuth - m.declination)).toBeLessThanOrEqual(1e-9)
    }
    // the declination moves over a month: a single value for the window would be off by this much
    const d0 = (await declination(40.7, -74, cr.crossings[0].time)).declination,
      d1 = (await declination(40.7, -74, cr.crossings.at(-1).time)).declination
    expect(Math.abs(d1 - d0)).toBeGreaterThan(1e-4)
    const al = (
      await get(
        "/v1/alignment?body=moon&targetLat=40.68925&targetLon=-74.0445&targetHeight=63.4&height=-30.9&start=2026-11-01T00:00:00Z&end=2026-12-01T00:00:00Z&stepSeconds=1800&maxDistanceKm=20&lat=40.6892&lon=-74.076&azimuthRef=magnetic&include=sun",
      )
    ).body
    expect(al.track.length).toBeGreaterThan(0)
    for (const p of al.track) {
      const m = await declination(p.lat, p.lon, p.time, { h: p.heightEllipsoid, ref: "ellipsoid" })
      expect(circ(p.azimuthMagnetic, p.azimuth - m.declination)).toBeLessThanOrEqual(1e-9)
    }
    expect(al.conventions.azimuthRef).toMatch(/fromObserver\.passes\[\]\.azimuthMagnetic is azimuthToTarget/)
    expect(al.fromObserver.passes.length).toBeGreaterThan(0)
    for (const x of al.fromObserver.passes) {
      const m = await declination(40.6892, -74.076, x.time, { h: -30.9, ref: "ellipsoid" })
      expect(circ(x.azimuthMagnetic, al.fromObserver.azimuthToTarget - m.declination)).toBeLessThanOrEqual(1e-9)
      expect(circ(x.sun.azimuthMagnetic, x.sun.azimuth - m.declination)).toBeLessThanOrEqual(1e-9)
    }
  }, 60_000)

  it("in a compass blackout zone the bearing is null, never a usable-looking number", async () => {
    const t = "2026-11-21T00:00:00Z"
    expect((await declination(85.5, 134, t)).compass).toBe("blackout")
    const p = (await get(`/v1/position?lat=85.5&lon=134&time=${t}&azimuthRef=magnetic`)).body
    expect(p.sun.azimuthMagnetic).toBeNull()
    expect(p.moon.azimuthMagnetic).toBeNull()
    expect(p.conventions.azimuthRef).toMatch(/null where WMM2025's compass zone is blackout/)
  })

  it("without it, or with azimuthRef=true, every response is byte-identical; day does not take it", async () => {
    for (const q of [
      "/v1/position?lat=40.7127&lon=-74.0059&height=-22.6&time=2026-10-28T11:51:00Z",
      "/v1/track?lat=40.7&lon=-74&start=2026-11-21T00:00:00Z&end=2026-11-22T00:00:00Z",
      "/v1/crossing?lat=40.7&lon=-74&body=moon&altitude=0&include=sun&start=2026-11-21T00:00:00Z&end=2026-11-24T00:00:00Z",
    ]) {
      const plain = (await get(q)).body,
        t = (await get(q + "&azimuthRef=true")).body
      delete plain.provenance
      delete t.provenance
      expect(JSON.stringify(t)).toBe(JSON.stringify(plain))
      expect(JSON.stringify(plain)).not.toMatch(/azimuthMagnetic|azimuthRef/)
    }
    const r = await handler(
      new Request("http://x/v1/day?lat=40.7&lon=-74&date=2026-11-21&tz=America/New_York&azimuthRef=magnetic"),
    )
    expect(r.status).toBe(400)
    expect(((await r.json()) as any).message).toMatch(/azimuthRef/)
  })
})
