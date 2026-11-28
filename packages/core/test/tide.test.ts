// Harmonic tides (issue #5) against frozen official NOAA CO-OPS predictions for The Battery, NY (8518750): the station's 37
// published constituents (mdapi harcon.json, feet → metres) and Z0 = MSL − MLLW from its datums, against NOAA's own MLLW
// predictions (GMT, metric) at 6 minutes and at high / low water, for 2026-11-20..27 and 2026-07-01..07. Offline: the
// fixtures are in test/fixtures/noaa-8518750 (US government work, public domain; README "License").
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  CONSTITUENT_NAMES,
  type Constituent,
  type ConstituentName,
  type EquilibriumPotential,
  type Nodal,
  type StationForecast,
  equilibriumArgument,
  extrema,
  feetToMetres,
  height,
  metres,
  nodeFactors,
  speedOf,
  stationForecast,
  stationId,
  tideArguments,
  tideSeries,
} from "../src/tide.ts"

const D = resolve(__dirname, "fixtures/noaa-8518750")
const J = (f: string) => JSON.parse(readFileSync(`${D}/${f}`, "utf8"))
const gmt = (t: string) => Date.parse(t.replace(" ", "T") + ":00Z") // NOAA "YYYY-MM-DD HH:MM", GMT
const harcon = J("harcon.json") as {
  units: string
  HarmonicConstituents: Array<{ name: string; amplitude: number; phase_GMT: number; speed: number }>
}
const datum = (n: string) =>
  (J("datums.json").datums as Array<{ name: string; value: number }>).find((d) => d.name === n)!.value
const constituents: Constituent[] = harcon.HarmonicConstituents.map((c) => ({
  name: c.name as ConstituentName,
  amplitude: feetToMetres(c.amplitude),
  phaseGmtDeg: c.phase_GMT,
  speedDegPerHour: c.speed,
}))
const battery = (d: "MLLW" | "MSL" = "MLLW") =>
  stationForecast({
    station: stationId("8518750"),
    datum: d,
    z0: metres(d === "MLLW" ? datum("MSL") - datum("MLLW") : 0),
    constituents,
  })
const rms = (a: number[]) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length)

const scored = (w: "nov" | "jul", nodal: Nodal) => {
  const fc = battery()
  const six = J(`pred-6min-${w}.json`).predictions as Array<{ t: string; v: string }>
  const e = six.map((p) => height(fc, gmt(p.t), nodal) - Number(p.v))
  const hl = J(`pred-hilo-${w}.json`).predictions as Array<{ t: string; v: string; type: "H" | "L" }>
  const found = extrema(fc, gmt(hl[0]!.t) - 3 * 3600_000, gmt(hl.at(-1)!.t) + 3 * 3600_000, nodal).extrema
  const pairs = hl.map((o) => {
    const m = found.find(
      (x) => Math.abs(Date.parse(x.time) - gmt(o.t)) < 3600_000 && (x.type === "high") === (o.type === "H"),
    )
    return m && { dtMin: (Date.parse(m.time) - gmt(o.t)) / 60_000, dh: m.height - Number(o.v) }
  })
  const ok = pairs.filter((p) => p !== undefined)
  return {
    n: e.length,
    rms: rms(e),
    bias: e.reduce((s, x) => s + x, 0) / e.length,
    max: Math.max(...e.map(Math.abs)),
    hl: hl.length,
    matched: ok.length,
    found: found.length,
    tRms: rms(ok.map((p) => p.dtMin)),
    tMax: Math.max(...ok.map((p) => Math.abs(p.dtMin))),
    hRms: rms(ok.map((p) => p.dh)),
  }
}

describe("tide: The Battery (8518750) against NOAA's official predictions", () => {
  it("the fixtures are what the issue froze: feet, 37 constituents, MSL − MLLW = 0.783 m, 1920 / 31 and 1680 / 27 rows", () => {
    expect(harcon.units).toBe("feet")
    expect(constituents.map((c) => c.name).toSorted()).toEqual([...CONSTITUENT_NAMES].toSorted())
    expect(datum("MSL") - datum("MLLW")).toBeCloseTo(0.783, 9)
    expect(J("pred-6min-nov.json").predictions.length).toBe(1920)
    expect(J("pred-hilo-nov.json").predictions.length).toBe(31)
    expect(J("pred-6min-jul.json").predictions.length).toBe(1680)
    expect(J("pred-hilo-jul.json").predictions.length).toBe(27)
  })

  // The issue's bars hold for both nodal modes. Mid-year f, u (NOAA's practice) is tighter: those bars lock in what this
  // implementation measures (2026-11-28: 6-min RMS 0.16 / 0.14 cm, max 0.37 cm; high/low timing RMS 0.38 / 0.32 min, max
  // 0.81 min; height RMS 0.19 / 0.16 cm), well inside the prototype's starting bar (RMS ≤ 2.3 min, max ≤ 4.5 min).
  for (const w of ["nov", "jul"] as const)
    for (const nodal of ["mid-year", "instantaneous"] as const)
      it(`${w}, ${nodal}: 6-minute and high/low within the bars`, () => {
        const s = scored(w, nodal)
        expect(s.n).toBe(w === "nov" ? 1920 : 1680)
        expect(s.rms).toBeLessThanOrEqual(0.01)
        expect(s.matched).toBe(s.hl) // every official high and low
        expect(s.found).toBe(s.hl) // and no others
        expect(s.hRms).toBeLessThanOrEqual(0.01)
        expect(s.tRms).toBeLessThanOrEqual(2.3)
        expect(s.tMax).toBeLessThanOrEqual(4.5)
        if (nodal === "mid-year") {
          expect(s.rms).toBeLessThanOrEqual(0.0025)
          expect(s.max).toBeLessThanOrEqual(0.005)
          expect(Math.abs(s.bias)).toBeLessThanOrEqual(0.0005)
          expect(s.hRms).toBeLessThanOrEqual(0.0025)
          expect(s.tRms).toBeLessThanOrEqual(0.5)
          expect(s.tMax).toBeLessThanOrEqual(1)
        }
      })
})

describe("tide: invariants", () => {
  it("speeds from the Doodson numbers equal NOAA's published speeds (M1 included: τ + ṗ)", () => {
    for (const c of harcon.HarmonicConstituents)
      expect(Math.abs(speedOf(c.name as ConstituentName) - c.speed), c.name).toBeLessThan(1e-5)
  })
  it("arguments and V wrap to [0, 360) across centuries", () => {
    for (const y of [1972, 1999, 2026, 2100, 2149])
      for (const m of [0, 3, 6, 9]) {
        const a = tideArguments(Date.UTC(y, m, 17, 7, 13))
        for (const k of ["T", "s", "h", "p", "N", "p1", "tau", "P"] as const) {
          expect(a[k]).toBeGreaterThanOrEqual(0)
          expect(a[k]).toBeLessThan(360)
        }
        for (const n of CONSTITUENT_NAMES) {
          const v = equilibriumArgument(n, a)
          expect(v).toBeGreaterThanOrEqual(0)
          expect(v).toBeLessThan(360)
        }
      }
    expect(tideArguments(Date.UTC(2026, 0, 1)).T).toBe(180) // the mean Sun's hour angle at 00:00 UT
  })
  it("node factors stay in Schureman's ranges over a full 18.6-year nodal cycle", () => {
    // M2, K1, O1, K2: Schureman's published extremes (Table 14) ± 0.002. Mf, Mm, J1, OO1: the closed forms (eqs. 73–77)
    // at I = 18.3° and 28.6°, e.g. Mf = sin²I / (sin²ω·cos⁴(i/2)) ∈ [0.627, 1.453], ± 0.003.
    const range: Partial<Record<ConstituentName, [number, number]>> = {
      M2: [0.961, 1.04],
      K1: [0.88, 1.115],
      O1: [0.804, 1.185],
      K2: [0.744, 1.319],
      MF: [0.622, 1.456],
      MM: [0.868, 1.134],
      J1: [0.823, 1.168],
      OO1: [0.482, 1.787],
    }
    const seen: Partial<Record<ConstituentName, [number, number]>> = {}
    for (let d = 0; d < 6800; d += 10) {
      const a = tideArguments(Date.UTC(2020, 0, 1) + d * 86_400_000)
      expect(Math.abs(a.nu)).toBeLessThan(13.1)
      expect(Math.abs(a.xi)).toBeLessThan(12.1)
      expect(a.I).toBeGreaterThan(18.2)
      expect(a.I).toBeLessThan(28.7)
      for (const n of Object.keys(range) as ConstituentName[]) {
        const { f } = nodeFactors(n, a),
          [lo, hi] = range[n]!
        expect(f, n).toBeGreaterThanOrEqual(lo)
        expect(f, n).toBeLessThanOrEqual(hi)
        const s = (seen[n] ??= [Infinity, -Infinity])
        s[0] = Math.min(s[0], f)
        s[1] = Math.max(s[1], f)
      }
    }
    // the cycle is actually swept: M2's f spans most of its range
    expect(seen.M2![1] - seen.M2![0]).toBeGreaterThan(0.07)
  })
  it("a compound constituent's f is its members' product and its u and V their sums", () => {
    const a = tideArguments(Date.UTC(2026, 10, 21, 5))
    const M2 = nodeFactors("M2", a),
      S2 = nodeFactors("S2", a),
      O1 = nodeFactors("O1", a),
      K1 = nodeFactors("K1", a),
      N2 = nodeFactors("N2", a)
    const close = (x: number, y: number) => expect(Math.abs(x - y)).toBeLessThan(1e-12)
    close(nodeFactors("M4", a).f, M2.f ** 2)
    close(nodeFactors("M4", a).u, 2 * M2.u)
    close(nodeFactors("M8", a).f, M2.f ** 4)
    close(nodeFactors("MS4", a).f, M2.f * S2.f)
    close(nodeFactors("2MK3", a).u, M2.u + O1.u)
    close(nodeFactors("MK3", a).f, M2.f * K1.f)
    close(nodeFactors("MN4", a).u, M2.u + N2.u)
    close(nodeFactors("MU2", a).f, M2.f ** 2 * S2.f) // |−1| exponent: f multiplies even for a subtracted member
    const wrapD = (x: number) => ((x % 360) + 360) % 360
    close(wrapD(equilibriumArgument("MN4", a) - equilibriumArgument("M2", a) - equilibriumArgument("N2", a)) % 360, 0)
  })
  it("a datum shift (MSL vs MLLW) is the constant Z0, at every instant", () => {
    const mllw = battery("MLLW"),
      msl = battery("MSL")
    for (let k = 0; k < 50; k++) {
      const t = Date.UTC(2026, 10, 20) + k * 3_456_789
      expect(Math.abs(height(mllw, t) - height(msl, t) - 0.783)).toBeLessThan(1e-12)
    }
  })
  it("results carry their conventions; the series is the same numbers as height()", () => {
    const fc = battery(),
      t = [Date.UTC(2026, 10, 21), Date.UTC(2026, 10, 21, 1)]
    const s = tideSeries(fc, t, "instantaneous")
    expect(s.heights.map((x) => x.height)).toEqual(t.map((x) => height(fc, x, "instantaneous")))
    expect(s.conventions).toMatchObject({ nodal: "instantaneous", datum: "MLLW", station: "8518750" })
    expect(s.conventions.nodeFactors).toMatch(/Schureman \(1958\)/)
    expect(s.conventions.arguments).toMatch(/Meeus.*Simon et al\. 1994/)
    expect(s.conventions.z0).toMatch(/MSL .* above MLLW/)
    expect(extrema(fc, t[0]!, t[1]!).conventions.nodal).toBe("mid-year") // NOAA's practice is the default
  })
})

describe("tide: illegal states", () => {
  it("unknown, repeated or mis-speeded constituents are refused; amplitudes are not negative", () => {
    const one = constituents.find((c) => c.name === "M2")!
    const mk = (cs: Constituent[]) => () =>
      stationForecast({ station: stationId("x"), datum: "MSL", z0: metres(0), constituents: cs })
    expect(mk([{ ...one, name: "ZZ9" as ConstituentName }])).toThrow(/unknown constituent ZZ9/)
    expect(mk([one, one])).toThrow(/M2 given twice/)
    expect(mk([{ ...one, speedDegPerHour: 30 }])).toThrow(/not M2's speed/)
    expect(mk([{ ...one, amplitude: metres(-1) }])).toThrow(/≥ 0/)
    expect(() => stationId("")).toThrow()
    expect(() => stationId("85 18750")).toThrow()
  })
  it("types: feet are not metres, and an equilibrium potential is not a station forecast", () => {
    const pot: EquilibriumPotential = { kind: "equilibrium-potential", constituents: [] }
    // @ts-expect-error an equilibrium potential is not a water level anywhere
    const bad: StationForecast = pot
    expect(bad.kind).toBe("equilibrium-potential")
    // @ts-expect-error a bare number (feet from mdapi, say) is not Metres: convert with feetToMetres
    const c: Constituent = { name: "M2", amplitude: 2.201, phaseGmtDeg: 18.2, speedDegPerHour: 28.984104 }
    expect(c.amplitude).toBe(2.201)
    expect(feetToMetres(1)).toBe(0.3048)
  })
  it("core stays pure: tide.ts imports nothing but core math", () => {
    const src = readFileSync(resolve(__dirname, "../src/tide.ts"), "utf8")
    expect([...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1])).toEqual(["./linalg.ts"])
    expect(src).not.toMatch(/\bfetch\(|node:|caches\.|Date\.now\(/)
  })
})
