// Harmonic tide prediction from caller-supplied station constituents (issue #5): the method NOAA CO-OPS uses,
//   h(t) = Z0 + Σ f_i · H_i · cos(V_i(t) + u_i − κ_i)
// with H, κ (Greenwich phase) from a station's harmonic analysis, V the equilibrium argument and f, u the node factors.
// Pure: no I/O, no DE440. A harbour tide is not the equilibrium tide (bathymetry, resonance and friction move high water by
// hours and the range by feet), so this never derives a water level from ephemeris states; it evaluates the station's own
// harmonic constants. Fetching constituents or datums (NOAA CO-OPS mdapi, PORTS, USGS) is composition outside core.
//
// Astronomical arguments: mean longitudes from Meeus, Astronomical Algorithms (2nd ed.) eqs. 25.2, 47.1, 47.7 and the
// perigee as L′ − M′ (47.1 − 47.4), in Simon et al. (1994)'s polynomial form; mean obliquity eq. 22.2.
// Node factors and the u corrections: Schureman, Manual of Harmonic Analysis and Prediction of Tides, Special Publication 98
// (Coast and Geodetic Survey, 1958; repr. 1971), Table 2 and eqs. 73–78, 149, 195–235.
import { DEG } from "./linalg.ts"

// ─────────────── types: illegal states unrepresentable ───────────────

/** The 37 constituents NOAA CO-OPS publishes per station (mdapi harcon.json), by NOAA's names. */
export const CONSTITUENT_NAMES = [
  "M2",
  "S2",
  "N2",
  "K1",
  "M4",
  "O1",
  "M6",
  "MK3",
  "S4",
  "MN4",
  "NU2",
  "S6",
  "MU2",
  "2N2",
  "OO1",
  "LAM2",
  "S1",
  "M1",
  "J1",
  "MM",
  "SSA",
  "SA",
  "MSF",
  "MF",
  "RHO",
  "Q1",
  "T2",
  "R2",
  "2Q1",
  "P1",
  "2SM2",
  "M3",
  "L2",
  "2MK3",
  "K2",
  "M8",
  "MS4",
] as const
export type ConstituentName = (typeof CONSTITUENT_NAMES)[number]
/** Tidal datums a forecast can be referred to (NOAA CO-OPS names). */
export type Datum = "MLLW" | "MLW" | "MSL" | "MTL" | "DTL" | "MHW" | "MHHW" | "NAVD88" | "STND"
/** A station label carried on the forecast (e.g. NOAA "8518750"); a name, not a handle to fetch anything with. */
export type StationId = string & { readonly __brand: "StationId" }
export const stationId = (s: string): StationId => {
  if (!/^\S+$/.test(s)) throw new Error(`station id ${JSON.stringify(s)}: a non-empty label without spaces`)
  return s as StationId
}
/** Metres. Amplitudes and Z0 are metres everywhere; feet (the mdapi default) must be converted at the edge. */
export type Metres = number & { readonly __unit: "m" }
export const metres = (x: number): Metres => x as Metres
export const FOOT_M = 0.3048
export const feetToMetres = (ft: number): Metres => (ft * FOOT_M) as Metres

/** One harmonic constant: amplitude H, Greenwich phase lag κ (NOAA "phase_GMT"), speed (degrees per hour). */
export interface Constituent {
  readonly name: ConstituentName
  readonly amplitude: Metres
  readonly phaseGmtDeg: number
  readonly speedDegPerHour: number
}
/** A station's harmonic prediction: constituents analysed about MSL and Z0 = the height of MSL above `datum`. */
export interface StationForecast {
  readonly kind: "station-forecast"
  readonly station: StationId
  readonly datum: Datum
  readonly z0: Metres
  readonly constituents: ReadonlyArray<Constituent>
}
/** The equilibrium tidal potential (forcing from the Sun's and Moon's positions). A different thing from a station forecast:
 *  it is not a water level anywhere, so it cannot be passed where a StationForecast is required (the kinds differ). */
export interface EquilibriumPotential {
  readonly kind: "equilibrium-potential"
  readonly constituents: ReadonlyArray<{ readonly name: ConstituentName; readonly amplitude: Metres }>
}
export type Nodal = "mid-year" | "instantaneous"

/** Validate and freeze a forecast: known names, each at most once, finite numbers, a speed that matches the constituent. */
export const stationForecast = (f: {
  station: StationId
  datum: Datum
  z0: Metres
  constituents: ReadonlyArray<Constituent>
}): StationForecast => {
  const seen = new Set<string>()
  for (const c of f.constituents) {
    if (!(CONSTITUENT_NAMES as ReadonlyArray<string>).includes(c.name)) throw new Error(`unknown constituent ${c.name}`)
    if (seen.has(c.name)) throw new Error(`constituent ${c.name} given twice`)
    seen.add(c.name)
    for (const [k, v] of [
      ["amplitude", c.amplitude],
      ["phaseGmtDeg", c.phaseGmtDeg],
      ["speedDegPerHour", c.speedDegPerHour],
    ] as const)
      if (!Number.isFinite(v)) throw new Error(`${c.name}.${k} must be a finite number`)
    if (c.amplitude < 0) throw new Error(`${c.name}.amplitude must be ≥ 0 (a phase carries the sign)`)
    const want = speedOf(c.name)
    if (Math.abs(c.speedDegPerHour - want) > 1e-4)
      throw new Error(`${c.name}.speedDegPerHour ${c.speedDegPerHour} is not ${c.name}'s speed (${want.toFixed(7)}°/h)`)
  }
  if (!Number.isFinite(f.z0)) throw new Error("z0 must be a finite number of metres")
  return Object.freeze({ kind: "station-forecast", ...f, constituents: Object.freeze([...f.constituents]) })
}

// ─────────────── astronomical arguments ───────────────

const J2000_MS = Date.UTC(2000, 0, 1, 12)
const wrap = (x: number) => ((x % 360) + 360) % 360
/** Julian centuries from J2000.0. UT for TT: ΔT (≈ 69 s) moves s by 0.0004°, far below the method's residuals. */
const centuries = (utcMs: number) => (utcMs - J2000_MS) / (36525 * 86_400_000)

export interface TideArguments {
  /** Greenwich hour angle of the mean Sun, degrees (180° at 00:00 UT) */
  readonly T: number
  /** mean longitudes, degrees: Moon s, Sun h, lunar perigee p, lunar ascending node N, solar perigee p1 */
  readonly s: number
  readonly h: number
  readonly p: number
  readonly N: number
  readonly p1: number
  /** mean lunar time τ = T + h − s, degrees */
  readonly tau: number
  /** mean obliquity ω and the Moon's orbit inclination i (Schureman's constant), degrees */
  readonly omega: number
  readonly i: number
  /** inclination of the lunar orbit to the equator I, and ξ, ν, ν′, ν″ (Schureman eqs. 197–203, 224, 232), degrees */
  readonly I: number
  readonly xi: number
  readonly nu: number
  readonly nup: number
  readonly nupp: number
  /** P = p − ξ, degrees */
  readonly P: number
}
const LUNAR_INCLINATION = 5.145 // degrees, Schureman

/** Every argument the prediction needs at one instant (the issue's `arguments(t)`; `arguments` is reserved in a module). */
export const tideArguments = (utcMs: number): TideArguments => {
  const t = centuries(utcMs),
    t2 = t * t,
    t3 = t2 * t,
    t4 = t3 * t
  const s = wrap(218.3164477 + 481267.88123421 * t - 0.0015786 * t2 + t3 / 538841 - t4 / 65194000)
  const h = wrap(280.46646 + 36000.76983 * t + 0.0003032 * t2)
  const p = wrap(83.3532465 + 4069.0137287 * t - 0.01032 * t2 - t3 / 80053 + t4 / 18999000)
  const N = wrap(125.0445479 - 1934.1362891 * t + 0.0020754 * t2 + t3 / 467441 - t4 / 60616000)
  const p1 = wrap(282.93735 + 1.71946 * t + 0.00046 * t2)
  const day = 86_400_000,
    T = wrap(180 + (360 * (((utcMs % day) + day) % day)) / day)
  const omega = 23.439291 - 0.0130042 * t,
    i = LUNAR_INCLINATION
  const o = omega * DEG,
    ir = i * DEG,
    n = N * DEG
  const I = Math.acos(Math.cos(ir) * Math.cos(o) - Math.sin(ir) * Math.sin(o) * Math.cos(n))
  // Schureman eqs. 197–198 (Napier's analogies): (ν + ξ)/2 and (ν − ξ)/2 from N/2
  const e1 = Math.atan((Math.cos(0.5 * (o - ir)) / Math.cos(0.5 * (o + ir))) * Math.tan(0.5 * n)) - 0.5 * n,
    e2 = Math.atan((Math.sin(0.5 * (o - ir)) / Math.sin(0.5 * (o + ir))) * Math.tan(0.5 * n)) - 0.5 * n
  // reported in (−π, π]: the atan branch on tan(N/2) puts e1 + e2 near −2π for N/2 past 90°
  const pm = (x: number) => x - 2 * Math.PI * Math.round(x / (2 * Math.PI))
  const xi = pm(-(e1 + e2)),
    nu = pm(e1 - e2)
  const nup = Math.atan2(Math.sin(2 * I) * Math.sin(nu), Math.sin(2 * I) * Math.cos(nu) + 0.3347) // eq. 224
  const nupp = 0.5 * Math.atan2(Math.sin(I) ** 2 * Math.sin(2 * nu), Math.sin(I) ** 2 * Math.cos(2 * nu) + 0.0727) // eq. 232
  return {
    T,
    s,
    h,
    p,
    N,
    p1,
    tau: wrap(T + h - s),
    omega,
    i,
    I: I / DEG,
    xi: xi / DEG,
    nu: nu / DEG,
    nup: nup / DEG,
    nupp: nupp / DEG,
    P: wrap(p - xi / DEG),
  }
}

// ─────────────── constituents: V (Doodson / XDO), f and u (Schureman Table 2) ───────────────

/** Coefficients on [τ, s, h, p, N, p1, 90°]. */
type Xdo = readonly [number, number, number, number, number, number, number]
type NodeFn = (a: TideArguments) => number
interface Base {
  readonly xdo: Xdo
  readonly f: NodeFn
  readonly u: NodeFn
}
const r = (x: number) => x * DEG
const one: NodeFn = () => 1,
  zero: NodeFn = () => 0
// Schureman's node factors: the instantaneous value over its 18.6-year mean (eqs. 65–71 for the means)
const fMm: NodeFn = (a) =>
  (2 / 3 - Math.sin(r(a.I)) ** 2) / ((2 / 3 - Math.sin(r(a.omega)) ** 2) * (1 - 1.5 * Math.sin(r(a.i)) ** 2)) // 73
const fMf: NodeFn = (a) => Math.sin(r(a.I)) ** 2 / (Math.sin(r(a.omega)) ** 2 * Math.cos(r(0.5 * a.i)) ** 4) // 74
const fO1: NodeFn = (a) =>
  (Math.sin(r(a.I)) * Math.cos(r(0.5 * a.I)) ** 2) /
  (Math.sin(r(a.omega)) * Math.cos(r(0.5 * a.omega)) ** 2 * Math.cos(r(0.5 * a.i)) ** 4) // 75
const fJ1: NodeFn = (a) => Math.sin(r(2 * a.I)) / (Math.sin(r(2 * a.omega)) * (1 - 1.5 * Math.sin(r(a.i)) ** 2)) // 76
const fOO1: NodeFn = (a) =>
  (Math.sin(r(a.I)) * Math.sin(r(0.5 * a.I)) ** 2) /
  (Math.sin(r(a.omega)) * Math.sin(r(0.5 * a.omega)) ** 2 * Math.cos(r(0.5 * a.i)) ** 4) // 77
const fM2: NodeFn = (a) => Math.cos(r(0.5 * a.I)) ** 4 / (Math.cos(r(0.5 * a.omega)) ** 4 * Math.cos(r(0.5 * a.i)) ** 4) // 78
const fK1: NodeFn = (a) => {
  const mean = 0.5023 * Math.sin(r(2 * a.omega)) * (1 - 1.5 * Math.sin(r(a.i)) ** 2) + 0.1681
  return (
    Math.sqrt(0.2523 * Math.sin(r(2 * a.I)) ** 2 + 0.1689 * Math.sin(r(2 * a.I)) * Math.cos(r(a.nu)) + 0.0283) / mean
  ) // 227
}
const fK2: NodeFn = (a) => {
  const mean = 0.5023 * Math.sin(r(a.omega)) ** 2 * (1 - 1.5 * Math.sin(r(a.i)) ** 2) + 0.0365
  return (
    Math.sqrt(0.2523 * Math.sin(r(a.I)) ** 4 + 0.0367 * Math.sin(r(a.I)) ** 2 * Math.cos(r(2 * a.nu)) + 0.0013) / mean
  ) // 235
}
const fL2: NodeFn = (a) => {
  const tI = Math.tan(r(0.5 * a.I))
  return fM2(a) * Math.sqrt(1 - 12 * tI ** 2 * Math.cos(r(2 * a.P)) + 36 * tI ** 4) // 215 (1/Ra)
}
const fM1: NodeFn = (a) => {
  const cI = Math.cos(r(a.I)),
    ch = Math.cos(r(0.5 * a.I))
  return fO1(a) * Math.sqrt(0.25 + 1.5 * cI * Math.cos(r(2 * a.P)) * ch ** -0.5 + 2.25 * cI ** 2 * ch ** -4) // 206 (1/Qa)
}
const uMf: NodeFn = (a) => -2 * a.xi
const uO1: NodeFn = (a) => 2 * a.xi - a.nu
const uJ1: NodeFn = (a) => -a.nu
const uOO1: NodeFn = (a) => -2 * a.xi - a.nu
const uM2: NodeFn = (a) => 2 * a.xi - 2 * a.nu
const uK1: NodeFn = (a) => -a.nup
const uK2: NodeFn = (a) => -2 * a.nupp
const uL2: NodeFn = (a) => {
  const R = Math.atan(Math.sin(r(2 * a.P)) / ((1 / 6) * Math.tan(r(0.5 * a.I)) ** -2 - Math.cos(r(2 * a.P)))) / DEG // 214
  return 2 * a.xi - 2 * a.nu - R
}
// M1 (Schureman §§ 126–127, eqs. 202–207): the resultant of two lunar terms, whose phase advances with the perigee through Q.
// V = T − s + h + p − 90° (τ + p − 90°), u = ξ − ν + Q − p: bounded, since Q is taken with atan2 and so follows P = p − ξ
// continuously (atan would jump 180° where P crosses 90° and 270°). M1's speed is then τ + ṗ = 14.4966939°/h, NOAA's.
// Measured against NOAA's predictions for 8518750 (test/tide.test.ts), this phase gives 6-minute RMS 0.16 cm; the same
// with 180° added (the τ + 90° form some implementations use) gives 0.62 cm.
const M1_Q = (a: TideArguments) => {
  const cI = Math.cos(r(a.I))
  return Math.atan2((5 * cI - 1) * Math.sin(r(a.P)), (7 * cI + 1) * Math.cos(r(a.P))) / DEG
}
const uM1: NodeFn = (a) => a.xi - a.nu + M1_Q(a) - a.p

const BASE: Record<string, Base> = {
  SA: { xdo: [0, 0, 1, 0, 0, 0, 0], f: one, u: zero },
  SSA: { xdo: [0, 0, 2, 0, 0, 0, 0], f: one, u: zero },
  MM: { xdo: [0, 1, 0, -1, 0, 0, 0], f: fMm, u: zero },
  MF: { xdo: [0, 2, 0, 0, 0, 0, 0], f: fMf, u: uMf },
  Q1: { xdo: [1, -2, 0, 1, 0, 0, 1], f: fO1, u: uO1 },
  O1: { xdo: [1, -1, 0, 0, 0, 0, 1], f: fO1, u: uO1 },
  M1: { xdo: [1, 0, 0, 1, 0, 0, -1], f: fM1, u: uM1 },
  P1: { xdo: [1, 1, -2, 0, 0, 0, 1], f: one, u: zero },
  S1: { xdo: [1, 1, -1, 0, 0, 0, 0], f: one, u: zero },
  K1: { xdo: [1, 1, 0, 0, 0, 0, -1], f: fK1, u: uK1 },
  J1: { xdo: [1, 2, 0, -1, 0, 0, -1], f: fJ1, u: uJ1 },
  OO1: { xdo: [1, 3, 0, 0, 0, 0, -1], f: fOO1, u: uOO1 },
  "2N2": { xdo: [2, -2, 0, 2, 0, 0, 0], f: fM2, u: uM2 },
  N2: { xdo: [2, -1, 0, 1, 0, 0, 0], f: fM2, u: uM2 },
  NU2: { xdo: [2, -1, 2, -1, 0, 0, 0], f: fM2, u: uM2 },
  M2: { xdo: [2, 0, 0, 0, 0, 0, 0], f: fM2, u: uM2 },
  LAM2: { xdo: [2, 1, -2, 1, 0, 0, 2], f: fM2, u: uM2 },
  L2: { xdo: [2, 1, 0, -1, 0, 0, 2], f: fL2, u: uL2 },
  T2: { xdo: [2, 2, -3, 0, 0, 1, 0], f: one, u: zero },
  S2: { xdo: [2, 2, -2, 0, 0, 0, 0], f: one, u: zero },
  R2: { xdo: [2, 2, -1, 0, 0, -1, 2], f: one, u: zero },
  K2: { xdo: [2, 2, 0, 0, 0, 0, 0], f: fK2, u: uK2 },
  M3: { xdo: [3, 0, 0, 0, 0, 0, 0], f: (a) => fM2(a) ** 1.5, u: (a) => 1.5 * uM2(a) }, // eq. 149
}
/** Compound constituents: V and u are the members' sums, f the product (Schureman §§ 141–149). */
const COMPOUND: Record<string, ReadonlyArray<readonly [string, number]>> = {
  MSF: [
    ["S2", 1],
    ["M2", -1],
  ],
  "2Q1": [
    ["N2", 1],
    ["J1", -1],
  ],
  RHO: [
    ["NU2", 1],
    ["K1", -1],
  ],
  MU2: [
    ["M2", 2],
    ["S2", -1],
  ],
  "2SM2": [
    ["S2", 2],
    ["M2", -1],
  ],
  "2MK3": [
    ["M2", 1],
    ["O1", 1],
  ],
  MK3: [
    ["M2", 1],
    ["K1", 1],
  ],
  MN4: [
    ["M2", 1],
    ["N2", 1],
  ],
  M4: [["M2", 2]],
  MS4: [
    ["M2", 1],
    ["S2", 1],
  ],
  S4: [["S2", 2]],
  M6: [["M2", 3]],
  S6: [["S2", 3]],
  M8: [["M2", 4]],
}
const members = (name: ConstituentName): ReadonlyArray<readonly [Base, number]> =>
  BASE[name] ? [[BASE[name]!, 1]] : COMPOUND[name]!.map(([m, k]) => [BASE[m]!, k] as const)

/** Speeds of the arguments, degrees per hour (d/dt of the polynomials at J2000). */
const RATES: Xdo = [
  15 + 36000.76983 / 876600 - 481267.88123421 / 876600, // τ
  481267.88123421 / 876600, // s
  36000.76983 / 876600, // h
  4069.0137287 / 876600, // p
  -1934.1362891 / 876600, // N
  1.71946 / 876600, // p1
  0,
]
const dot = (x: Xdo, y: Xdo) => x.reduce((acc, v, k) => acc + v * y[k]!, 0)
/** A constituent's speed from its Doodson numbers, degrees per hour. */
export const speedOf = (name: ConstituentName): number =>
  members(name).reduce((acc, [b, k]) => acc + k * dot(b.xdo, RATES), 0)

const argsVector = (a: TideArguments): Xdo => [a.tau, a.s, a.h, a.p, a.N, a.p1, 90]
/** Equilibrium argument V (degrees, [0, 360)) at the arguments' instant. */
export const equilibriumArgument = (name: ConstituentName, a: TideArguments): number =>
  wrap(members(name).reduce((acc, [b, k]) => acc + k * dot(b.xdo, argsVector(a)), 0))
/** Node factor f and correction u (degrees). */
export const nodeFactors = (name: ConstituentName, a: TideArguments): { f: number; u: number } =>
  members(name).reduce((acc, [b, k]) => ({ f: acc.f * b.f(a) ** Math.abs(k), u: acc.u + k * b.u(a) }), { f: 1, u: 0 })

// ─────────────── prediction ───────────────

/** NOAA practice: f and u held for the calendar year, evaluated at 1 July 00:00 UT. */
const midYearMs = (utcMs: number) => Date.UTC(new Date(utcMs).getUTCFullYear(), 6, 1)
const nodalAt = (utcMs: number, nodal: Nodal) => tideArguments(nodal === "mid-year" ? midYearMs(utcMs) : utcMs)

/** Water level at one instant, metres above the forecast's datum. */
export const height = (fc: StationForecast, utcMs: number, nodal: Nodal = "mid-year"): Metres => {
  const a = tideArguments(utcMs),
    n = nodal === "mid-year" ? nodalAt(utcMs, nodal) : a
  let sum = fc.z0 as number
  for (const c of fc.constituents) {
    const { f, u } = nodeFactors(c.name, n)
    sum += f * c.amplitude * Math.cos((equilibriumArgument(c.name, a) + u - c.phaseGmtDeg) * DEG)
  }
  return sum as Metres
}

export const tideConventions = (fc: StationForecast, nodal: Nodal) => ({
  method:
    "h(t) = Z0 + Σ f·H·cos(V(t) + u − κ): the station's harmonic constants (H, κ Greenwich phase), not the equilibrium tide",
  arguments:
    "s, h, p, N, p1: Meeus, Astronomical Algorithms, eqs. 25.2, 47.1, 47.7 (Simon et al. 1994 polynomials); T = Greenwich hour angle of the mean Sun (180° at 00:00 UT); τ = T + h − s; V from Doodson coefficients on [τ, s, h, p, N, p1, 90°]",
  nodeFactors: `Schureman (1958) Table 2, eqs. 73–78, 149, 197–235; compound constituents: V, u summed and f multiplied over members. ${nodal === "mid-year" ? "mid-year: f and u held for the calendar year at 1 July 00:00 UT (NOAA practice)" : "instantaneous: f and u at each instant"}`,
  nodal,
  station: fc.station,
  datum: fc.datum,
  z0: `Z0 = ${fc.z0} m: the height of MSL (the analysis level) above ${fc.datum}`,
  constituents: fc.constituents.map((c) => c.name),
  units: "metres; times UTC",
})

/** Heights at given instants, with the conventions used. */
export const tideSeries = (fc: StationForecast, utcMs: ReadonlyArray<number>, nodal: Nodal = "mid-year") => ({
  station: fc.station,
  datum: fc.datum,
  heights: utcMs.map((t) => ({ time: new Date(t).toISOString(), height: height(fc, t, nodal) })),
  conventions: tideConventions(fc, nodal),
})

/** High and low waters in [startMs, endMs): roots of dh/dt, sampled every 6 minutes and refined to 1 ms. */
export const extrema = (fc: StationForecast, startMs: number, endMs: number, nodal: Nodal = "mid-year") => {
  const dh = (t: number) => (height(fc, t + 500, nodal) - height(fc, t - 500, nodal)) / 1000
  const STEP = 360_000,
    out: Array<{ time: string; type: "high" | "low"; height: Metres }> = []
  let a = startMs,
    fa = dh(a)
  for (let b = startMs + STEP; a < endMs; b += STEP) {
    const bb = Math.min(b, endMs),
      fb = dh(bb)
    if (fa > 0 !== fb > 0) {
      let lo = a,
        hi = bb,
        flo = fa
      while (hi - lo > 1) {
        const m = (lo + hi) / 2,
          fm = dh(m)
        if (fm > 0 === flo > 0) {
          lo = m
          flo = fm
        } else hi = m
      }
      const t = Math.round((lo + hi) / 2)
      if (t >= startMs && t < endMs)
        out.push({ time: new Date(t).toISOString(), type: fa > 0 ? "high" : "low", height: height(fc, t, nodal) })
    }
    a = bb
    fa = fb
  }
  return { station: fc.station, datum: fc.datum, extrema: out, conventions: tideConventions(fc, nodal) }
}
