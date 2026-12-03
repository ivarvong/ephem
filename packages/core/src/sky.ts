// Request-level wrappers for /v1/position, /v1/day and /v1/crossing: resolve heights (EGM96), the horizon and refraction
// inputs, run the pure computation, and state every convention used. Output = the @ephem/api response minus provenance.
import type { BlockSource, BodyName } from "./ephemeris.ts"
import {
  type Limb,
  type HeightRef,
  type HorizonSpec,
  P_DEFAULT,
  REFRACTION_CEIL,
  REFRACTION_FLOOR,
  T_DEFAULT,
  K_TERRESTRIAL,
  horizonOf,
  refraction,
} from "./horizon.ts"
import { GEOID, type ObserverHeights, observerHeights } from "./geoid.ts"
import { position, RATE_METHOD } from "./position.ts"
import {
  type HorizonProfile,
  DAY_THRESHOLDS,
  MAX_CROSSING_WINDOW_DAYS,
  MAX_CROSSING_WINDOW_MS,
  azimuthArc,
  azimuthCrossing,
  crossing,
  crossingLooker,
  day,
  localDay,
  parseProfile,
} from "./day.ts"
import { isoMs } from "./time.ts"
import { track } from "./track.ts"
import { CONTEXT_CONVENTIONS, type Include, contextAt } from "./context.ts"
import { type Aim, AIM_DEFINITIONS } from "./aim.ts"
import { AZIMUTH_REF_CONVENTIONS, type AzimuthRef, magneticAzimuth, withMagnetic } from "./magnetic.ts"

export interface SkyObserverInput {
  readonly lat: number
  readonly lon: number
  readonly height?: number | undefined
  readonly heightRef?: HeightRef | undefined
  /** magnetic: every azimuth gets a sibling azimuthMagnetic (magnetic.ts); default true, response unchanged */
  readonly azimuthRef?: AzimuthRef | undefined
}
const azimuthRefOut = (o: SkyObserverInput) =>
  o.azimuthRef === "magnetic" ? { azimuthRef: AZIMUTH_REF_CONVENTIONS } : {}
const geoOf = (o: SkyObserverInput) => {
  const h = observerHeights(o.lat, o.lon, o.height, o.heightRef)
  return { h, geo: { lat: o.lat, lon: o.lon, height: h.heightEllipsoid } }
}
const observerOut = (o: SkyObserverInput, h: ObserverHeights) => ({
  lat: o.lat,
  lon: o.lon,
  height: h.heightEllipsoid,
  heightEllipsoid: h.heightEllipsoid,
  heightMsl: h.heightMsl,
  geoidUndulation: h.geoidUndulation,
  heightRef: h.heightRef,
})
const geoidOut = { model: GEOID.model, source: GEOID.source, interpolationErrorM: GEOID.interpolationErrorM }
const RATES = { unit: "deg/min" as const, method: RATE_METHOD }
/** The one refraction model (every endpoint): stated verbatim in every conventions block. */
export const REFRACTION_MODEL =
  "R(a) = 34′·(P/1010)·(283/(273 + T))·cot(a + 7.31/(a + 4.4))/cot(7.31/4.4) for apparent altitude a (degrees) in [−1.6963°, 89.9°], 0 above: Bennett's (1982) shape normalised to the almanac's 34′ at the horizon (10 °C, 1010 hPa). The same function for /v1/position, /v1/day, /v1/crossing and /v1/alignment."
export const REFRACTION_UNCERTAINTY =
  "Bennett's shape is fitted to standard-atmosphere tables above 0°; at 0° a US Standard Atmosphere 1976 ray trace (reference/terrain_sunset) gives 33.9′ against this model's 34′. Below 0° it is an extrapolation: at the sea horizon it reads 0.1′ high from 10 m, 1.0′ from 320 m and 2.6′ from 1 000 m against that ray trace. Real refraction near the horizon depends on the temperature profile of the lowest air and varies with the weather by much more than that; treat sub-arcminute differences there as model, not sky."
const horizonOut = (
  hz:
    | { kind: "sea" | "geometric" | "custom"; altitude: number; dip: number | null }
    | { kind: "profile"; profile: HorizonProfile },
) =>
  hz.kind === "profile"
    ? {
        kind: "profile" as const,
        altitude: null,
        dip: null,
        terrestrialRefractionK: K_TERRESTRIAL,
        profile: hz.profile.az.map((a, i) => ({ azimuth: a, elevation: hz.profile.el[i]! })),
      }
    : { kind: hz.kind, altitude: hz.altitude, dip: hz.dip, terrestrialRefractionK: K_TERRESTRIAL, profile: null }

export type SkyResult<A> = { readonly ok: A } | { readonly error: string }
const floorError = (what: string, H: number, hMsl: number) =>
  `${what} is at ${H.toFixed(4)}° (sea-horizon dip from ${hMsl.toFixed(0)} m above sea level), below the refraction model's floor ${REFRACTION_FLOOR.toFixed(4)}°: pass horizon=geometric, horizon=<degrees ≥ ${REFRACTION_FLOOR.toFixed(4)}> or a horizonProfile`

// ─────────────── /v1/position ───────────────
export interface PositionRequest extends SkyObserverInput {
  readonly utcMs: number
  readonly temperature?: number | undefined
  readonly pressure?: number | undefined
  readonly horizon?: HorizonSpec | undefined
  readonly dut1?: number | undefined
}
export const positionRequest = (src: BlockSource, q: PositionRequest) => {
  const { h, geo } = geoOf(q),
    T = q.temperature ?? T_DEFAULT,
    P = q.pressure ?? P_DEFAULT
  const hz = horizonOf(q.horizon, h.heightMsl)
  const r = position(src, { utcMs: q.utcMs, geo, temperature: T, pressure: P, dut1: q.dut1, horizon: hz.altitude })
  return {
    time: r.time,
    observer: observerOut(q, h),
    ...(q.azimuthRef === "magnetic"
      ? (() => {
          const at = { lat: q.lat, lon: q.lon, heightEllipsoid: h.heightEllipsoid, utcMs: q.utcMs }
          return { sun: withMagnetic(r.sun, at), moon: withMagnetic(r.moon, at) }
        })()
      : { sun: r.sun, moon: r.moon }),
    conventions: {
      refraction: {
        model: REFRACTION_MODEL,
        temperatureC: T,
        pressureHpa: P,
        validFrom: Math.max(hz.altitude, REFRACTION_FLOOR),
        validTo: 90,
        uncertainty: REFRACTION_UNCERTAINTY,
      },
      horizon: horizonOut(hz),
      geoid: geoidOut,
      rates: RATES,
      ...azimuthRefOut(q),
    },
  }
}

// ─────────────── /v1/track ───────────────
export interface TrackRequest extends SkyObserverInput {
  readonly startMs: number
  readonly endMs: number
  readonly stepSeconds: number
  readonly temperature?: number | undefined
  readonly pressure?: number | undefined
  readonly horizon?: HorizonSpec | undefined
  readonly dut1?: number | undefined
}
/** The window is validated by the caller (track.ts trackWindowError). */
export const trackRequest = (src: BlockSource, q: TrackRequest) => {
  const { h, geo } = geoOf(q),
    T = q.temperature ?? T_DEFAULT,
    P = q.pressure ?? P_DEFAULT
  const hz = horizonOf(q.horizon, h.heightMsl)
  const r = track(src, {
    startMs: q.startMs,
    endMs: q.endMs,
    stepMs: q.stepSeconds * 1000,
    geo,
    temperature: T,
    pressure: P,
    horizon: hz.altitude,
    dut1: q.dut1,
  })
  return {
    start: isoMs(q.startMs),
    end: isoMs(q.endMs),
    stepSeconds: q.stepSeconds,
    count: r.count,
    observer: observerOut(q, h),
    ...(q.azimuthRef === "magnetic"
      ? (() => {
          const step = q.stepSeconds * 1000
          const mag = (b: typeof r.sun) =>
            withTrackMagnetic(b, (az, i) =>
              magneticAzimuth(az, {
                lat: q.lat,
                lon: q.lon,
                heightEllipsoid: h.heightEllipsoid,
                utcMs: q.startMs + i * step,
              }),
            )
          return { sun: mag(r.sun), moon: mag(r.moon) }
        })()
      : { sun: r.sun, moon: r.moon }),
    conventions: {
      refraction: {
        model: REFRACTION_MODEL,
        temperatureC: T,
        pressureHpa: P,
        validFrom: Math.max(hz.altitude, REFRACTION_FLOOR),
        validTo: 90,
        uncertainty: REFRACTION_UNCERTAINTY,
      },
      horizon: horizonOut(hz),
      geoid: geoidOut,
      ...azimuthRefOut(q),
    },
  }
}
/** A columnar body track plus azimuthMagnetic (one per sample) right after azimuth. */
const withTrackMagnetic = <B extends { azimuth: number[] }>(b: B, f: (az: number, i: number) => number | null) => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(b)) {
    out[k] = v
    if (k === "azimuth") out.azimuthMagnetic = b.azimuth.map(f)
  }
  return out as B & { azimuthMagnetic: Array<number | null> }
}

// ─────────────── /v1/day ───────────────
export interface DayRequest extends SkyObserverInput {
  readonly date: string
  readonly tz: string
  readonly temperature?: number | undefined
  readonly pressure?: number | undefined
  readonly horizon?: HorizonSpec | undefined
  readonly horizonProfile?: string | undefined
  readonly aim?: Limb | undefined
  readonly dut1?: number | undefined
}
type HorizonChoice =
  | { kind: "sea" | "geometric" | "custom"; altitude: number; dip: number | null }
  | { kind: "profile"; profile: HorizonProfile }
const resolveHorizon = (
  spec: HorizonSpec | undefined,
  profile: string | undefined,
  hMsl: number,
): SkyResult<HorizonChoice> => {
  if (profile !== undefined) {
    if (spec !== undefined)
      return { error: "give horizon (sea, geometric or degrees) or horizonProfile (a skyline), not both" }
    const p = parseProfile(profile)
    return typeof p === "string" ? { error: p } : { ok: { kind: "profile", profile: p } }
  }
  const hz = horizonOf(spec, hMsl)
  if (hz.altitude < REFRACTION_FLOOR) return { error: floorError("the horizon", hz.altitude, hMsl) }
  return { ok: hz }
}
export const dayRequest = (src: BlockSource, q: DayRequest): SkyResult<ReturnType<typeof dayOut>> => {
  const w = localDay(q.date, q.tz)
  if ("error" in w) return w
  const { h, geo } = geoOf(q),
    T = q.temperature ?? T_DEFAULT,
    P = q.pressure ?? P_DEFAULT,
    limb = q.aim ?? "upper"
  const hz = resolveHorizon(q.horizon, q.horizonProfile, h.heightMsl)
  if ("error" in hz) return hz
  const H = hz.ok.kind === "profile" ? hz.ok.profile : hz.ok.altitude
  const r = day(src, { date: q.date, tz: q.tz, geo, dut1: q.dut1, temperature: T, pressure: P, horizon: H, limb })
  return { ok: dayOut(q, h, r, hz.ok, T, P, limb) }
}
const dayOut = (
  q: DayRequest,
  h: ObserverHeights,
  r: ReturnType<typeof day>,
  hz: HorizonChoice,
  T: number,
  P: number,
  limb: Limb,
) => {
  const R = hz.kind === "profile" ? null : refraction(hz.altitude, T, P)
  return {
    date: r.date,
    tz: r.tz,
    start: r.start,
    end: r.end,
    observer: observerOut(q, h),
    events: r.events,
    conventions: {
      riseSet: {
        aim: { point: limb, definition: AIM_DEFINITIONS[limb] },
        definition: `rise/set: the ${limb === "center" ? "centre" : `${limb} limb`} of the Sun or Moon at apparent altitude = the horizon (true limb altitude = horizon − refraction at the horizon)`,
        horizon: horizonOut(hz),
        refraction: { model: REFRACTION_MODEL, temperatureC: T, pressureHpa: P, atHorizon: R },
        trueLimbAltitude: hz.kind === "profile" || R === null ? null : hz.altitude - R,
      },
      transit: "upper culmination: local apparent hour angle = 0",
      twilight: {
        quantity: "Sun centre true (vacuum) altitude, degrees; independent of height, horizon and refraction",
        civil: DAY_THRESHOLDS.civil,
        nautical: DAY_THRESHOLDS.nautical,
        astronomical: DAY_THRESHOLDS.astronomical,
      },
      goldenHour: { from: DAY_THRESHOLDS.goldenHour[0], to: DAY_THRESHOLDS.goldenHour[1] },
      blueHour: { from: DAY_THRESHOLDS.blueHour[0], to: DAY_THRESHOLDS.blueHour[1] },
      geoid: geoidOut,
    },
  }
}

// ─────────────── /v1/crossing ───────────────
export interface CrossingRequest extends SkyObserverInput {
  readonly startMs: number
  readonly endMs: number
  readonly body: BodyName
  readonly altitude?: number | undefined
  readonly altitudeType?: "true" | "apparent" | undefined
  readonly horizonProfile?: string | undefined
  readonly direction?: "rise" | "set" | "either" | undefined
  readonly temperature?: number | undefined
  readonly pressure?: number | undefined
  readonly dut1?: number | undefined
  readonly include?: ReadonlySet<Include> | undefined // sun, phase: context per crossing
  readonly aim?: Aim | undefined // which point of the disc: center (default), upper, lower, litCentroid (Moon only)
  readonly precision?: Precision | undefined // full (default) | compact: see COMPACT_PRECISION
  /** instead of altitude / horizonProfile: the instants the aimed point is on this azimuth (degrees true) */
  readonly azimuth?: number | undefined
  /** with azimuth: keep only instants when the aimed point's apparent altitude is at least this horizon; adds azimuthRange */
  readonly horizon?: HorizonSpec | undefined
}
export type Precision = "full" | "compact"
/** precision=compact, stated in conventions.precision. Rounding to these steps keeps every value far inside the model's own
 *  accuracy (a crossing is solved to a few ms; 0.001° is 3.6″). */
export const COMPACT_PRECISION =
  "compact: time to the nearest second; angles to 0.001°; altitudeRate to 0.00001°/min; illuminatedFraction to 0.0001"
const r3 = (x: number) => +x.toFixed(3),
  r4 = (x: number) => +x.toFixed(4),
  r5 = (x: number) => +x.toFixed(5)
const secondIso = (iso: string) =>
  new Date(Math.round(Date.parse(iso) / 1000) * 1000).toISOString().replace(".000Z", "Z")
/** One crossing row at precision=compact (pure; field order kept). */
export const compactCrossing = <
  C extends {
    time: string
    azimuth: number
    azimuthMagnetic?: number | null
    altitude: number
    altitudeRate: number
    apparentAltitude?: number | null
    aimOffset?: number
    aimAngle?: number | null
    sun?: { azimuth: number; azimuthMagnetic?: number | null; altitude: number; apparentAltitude: number | null }
    phase?: { phaseAngle: number; illuminatedFraction: number; elongation: number; brightLimbAngle: number }
  },
>(
  c: C,
): C => ({
  ...c,
  time: secondIso(c.time),
  azimuth: r3(c.azimuth) % 360,
  ...(c.azimuthMagnetic !== undefined
    ? { azimuthMagnetic: c.azimuthMagnetic === null ? null : r3(c.azimuthMagnetic) % 360 }
    : {}),
  altitude: r3(c.altitude),
  altitudeRate: r5(c.altitudeRate),
  ...(c.apparentAltitude !== undefined
    ? { apparentAltitude: c.apparentAltitude === null ? null : r3(c.apparentAltitude) }
    : {}),
  ...(c.aimOffset !== undefined ? { aimOffset: r3(c.aimOffset) } : {}),
  ...(c.aimAngle !== undefined ? { aimAngle: c.aimAngle === null ? null : r3(c.aimAngle) % 360 } : {}),
  ...(c.sun
    ? {
        sun: {
          ...c.sun,
          azimuth: r3(c.sun.azimuth) % 360,
          ...(c.sun.azimuthMagnetic !== undefined
            ? { azimuthMagnetic: c.sun.azimuthMagnetic === null ? null : r3(c.sun.azimuthMagnetic) % 360 }
            : {}),
          altitude: r3(c.sun.altitude),
          apparentAltitude: c.sun.apparentAltitude === null ? null : r3(c.sun.apparentAltitude),
        },
      }
    : {}),
  ...(c.phase
    ? {
        phase: {
          ...c.phase,
          phaseAngle: r3(c.phase.phaseAngle),
          illuminatedFraction: r4(c.phase.illuminatedFraction),
          elongation: r3(c.phase.elongation),
          brightLimbAngle: r3(c.phase.brightLimbAngle) % 360,
        },
      }
    : {}),
})
/** Window from start/end or from a local date + tz; validation messages are the API's. */
export const crossingWindow = (q: {
  start?: string | undefined
  end?: string | undefined
  date?: string | undefined
  tz?: string | undefined
}): SkyResult<{ startMs: number; endMs: number }> => {
  const byTime = q.start !== undefined || q.end !== undefined,
    byDate = q.date !== undefined || q.tz !== undefined
  if (byTime === byDate)
    return {
      error: `give the window as start and end (UTC, at most ${MAX_CROSSING_WINDOW_DAYS} days) or as date and tz (one local day): exactly one of the two`,
    }
  if (byTime) {
    if (q.start === undefined || q.end === undefined)
      return {
        error: `start and end go together (UTC ISO-8601 with Z, at most ${MAX_CROSSING_WINDOW_DAYS} days apart)`,
      }
    const a = Date.parse(q.start),
      b = Date.parse(q.end)
    if (!(b > a)) return { error: `end=${q.end} must be after start=${q.start}` }
    if (b - a > MAX_CROSSING_WINDOW_MS)
      return {
        error: `start…end spans ${((b - a) / 86_400_000).toFixed(1)} days; at most ${MAX_CROSSING_WINDOW_DAYS} days per request`,
      }
    return { ok: { startMs: a, endMs: b } }
  }
  if (q.date === undefined || q.tz === undefined)
    return { error: "date and tz go together (YYYY-MM-DD and an IANA zone such as America/New_York)" }
  return localDay(q.date, q.tz)
}
/** One crossing as the API returns it (either mode; optional fields by option). */
export type CrossingRow = ReturnType<typeof crossing>["crossings"][number] &
  ReturnType<typeof contextAt> & { apparentAltitude?: number | null; azimuthMagnetic?: number | null }
export const crossingRequest = (src: BlockSource, q: CrossingRequest) => {
  if (q.aim === "litCentroid" && q.body !== "moon")
    return {
      error:
        "aim=litCentroid is the Moon's lit-area centroid: it needs body=moon (for the Sun use center, upper or lower)",
    }
  const { h, geo } = geoOf(q),
    T = q.temperature ?? T_DEFAULT,
    P = q.pressure ?? P_DEFAULT
  const limb: Limb = q.aim === undefined || q.aim === "litCentroid" ? "center" : q.aim
  const given = [q.altitude, q.horizonProfile, q.azimuth].filter((x) => x !== undefined).length
  if (given !== 1)
    return {
      error:
        "give the altitude to cross (altitude, degrees), a skyline (horizonProfile) or an azimuth (azimuth, degrees true): exactly one",
    }
  if (q.azimuth !== undefined) return azimuthCrossingRequest(src, q, limb) as SkyResult<CrossingResult>
  if (q.horizon !== undefined)
    return { error: "horizon goes with azimuth (keep the instants above it); for altitude crossings give altitude" }
  let target: Parameters<typeof crossing>[1]["target"], profile: HorizonProfile | undefined
  if (q.horizonProfile !== undefined) {
    if (q.altitudeType !== undefined)
      return { error: "altitudeType goes with altitude; a horizonProfile is always apparent (drop altitudeType)" }
    const p = parseProfile(q.horizonProfile)
    if (typeof p === "string") return { error: p }
    profile = p
    target = { kind: "profile", profile: p, temperature: T, pressure: P }
  } else if ((q.altitudeType ?? "true") === "apparent") {
    if (q.altitude! < REFRACTION_FLOOR || q.altitude! > REFRACTION_CEIL)
      return {
        error: `an apparent altitude must lie in [${REFRACTION_FLOOR.toFixed(4)}, ${REFRACTION_CEIL}]° (the refraction model's range)`,
      }
    target = { kind: "apparent", altitude: q.altitude!, temperature: T, pressure: P }
  } else target = { kind: "true", altitude: q.altitude! }
  const r = crossing(src, {
    startMs: q.startMs,
    endMs: q.endMs,
    geo,
    dut1: q.dut1,
    body: q.body,
    limb,
    direction: q.direction ?? "either",
    target,
    ...(q.aim === "litCentroid" ? { aim: "litCentroid" as const } : {}),
  })
  return {
    ok: crossingOut(q, h, decorate(src, q, h, geo, T, P, r), target, limb, profile, T, P),
  } as SkyResult<CrossingResult>
}
/** Either mode's answer: altitude / horizonProfile (crossingOut) or azimuth (with azimuthRange when a horizon is given). */
export type CrossingResult = Omit<ReturnType<typeof crossingOut>, "crossings" | "conventions"> & {
  crossings: ReadonlyArray<CrossingRow>
  azimuthRange?: {
    horizon: number
    rise: ReturnType<typeof azimuthArc>
    set: ReturnType<typeof azimuthArc>
  }
  conventions: Omit<ReturnType<typeof crossingOut>["conventions"], "altitudeType"> & {
    altitudeType: "true" | "apparent" | "profile" | "azimuth"
  }
}
/** include context, azimuthRef=magnetic and precision=compact on crossing rows (either mode). */
const decorate = <C extends { time: string; azimuth: number; altitude: number; altitudeRate: number }>(
  src: BlockSource,
  q: CrossingRequest,
  h: ObserverHeights,
  geo: { lat: number; lon: number; height: number },
  T: number,
  P: number,
  r: { crossings: ReadonlyArray<C> },
) => {
  const inc = q.include ?? new Set<Include>()
  const withCtx =
    inc.size === 0
      ? r
      : {
          crossings: r.crossings.map((c) => ({
            ...c,
            ...contextAt(src, inc, geo, h.heightMsl, Date.parse(c.time), {
              dut1: q.dut1,
              temperature: T,
              pressure: P,
              azimuthRef: q.azimuthRef,
            }),
          })),
        }
  const withMag =
    q.azimuthRef === "magnetic"
      ? {
          crossings: withCtx.crossings.map((c) =>
            withMagnetic(c, { lat: q.lat, lon: q.lon, heightEllipsoid: h.heightEllipsoid, utcMs: Date.parse(c.time) }),
          ),
        }
      : withCtx
  return q.precision === "compact" ? { crossings: withMag.crossings.map(compactCrossing) } : withMag
}
const azimuthCrossingRequest = (src: BlockSource, q: CrossingRequest, limb: Limb) => {
  const A = q.azimuth!
  if (q.altitudeType !== undefined)
    return {
      error: "altitudeType goes with altitude; with azimuth every row gives true and apparent altitude",
    } as const
  const { h, geo } = geoOf(q),
    T = q.temperature ?? T_DEFAULT,
    P = q.pressure ?? P_DEFAULT
  const hz = q.horizon === undefined ? null : horizonOf(q.horizon, h.heightMsl)
  if (hz && hz.altitude < REFRACTION_FLOOR)
    return { error: floorError("the horizon", hz.altitude, h.heightMsl) } as const
  const litC = q.aim === "litCentroid" ? { aim: "litCentroid" as const } : {}
  // With a horizon, the rise/set sweep for azimuthRange samples the same grid as the azimuth sweep: one looker keeps the
  // grid's looks, so the second sweep reads them (366 days: ~1.9 → ~1.0× a single sweep's CPU).
  const look = hz === null ? undefined : crossingLooker(src, geo, q.dut1 ?? 0, q.startMs, q.endMs)
  const all = azimuthCrossing(src, {
    look,
    startMs: q.startMs,
    endMs: q.endMs,
    geo,
    dut1: q.dut1,
    body: q.body,
    limb,
    azimuth: A,
    temperature: T,
    pressure: P,
    ...litC,
  }).crossings
  const dir = q.direction ?? "either"
  const kept = all.filter(
    (c) =>
      (dir === "either" || c.direction === dir) &&
      (hz === null || (c.apparentAltitude !== null && c.apparentAltitude >= hz.altitude)),
  )
  // Where the aimed point rises and sets over the same horizon in this window: says "never from here" vs "not this window".
  const range =
    hz === null
      ? null
      : (() => {
          const rs = crossing(src, {
            look,
            startMs: q.startMs,
            endMs: q.endMs,
            geo,
            dut1: q.dut1,
            body: q.body,
            limb,
            direction: "either",
            target: { kind: "apparent", altitude: hz.altitude, temperature: T, pressure: P },
            ...litC,
          }).crossings
          return {
            horizon: hz.altitude,
            rise: azimuthArc(rs.filter((c) => c.direction === "rise").map((c) => c.azimuth)),
            set: azimuthArc(rs.filter((c) => c.direction === "set").map((c) => c.azimuth)),
          }
        })()
  const what = q.aim === "litCentroid" ? "lit-area centroid" : limb === "center" ? "centre" : `${limb} limb`
  return {
    ok: {
      body: q.body,
      start: isoMs(q.startMs),
      end: isoMs(q.endMs),
      observer: observerOut(q, h),
      crossings: decorate(src, q, h, geo, T, P, { crossings: kept }).crossings,
      ...(range ? { azimuthRange: range } : {}),
      conventions: {
        definition: `the ${what} on azimuth ${A}° true (limbs along the vertical share the centre's azimuth): every instant in the window${hz ? `, kept when the ${what}'s apparent altitude ≥ the horizon (${hz.altitude}°)` : ""}. direction: rise if the body's true altitude is increasing there, set if decreasing. apparentAltitude: the ${what}'s, null below the refraction model's floor.${range ? " azimuthRange: the smallest arcs (clockwise from → to) holding every rise and every set azimuth of the same point over the same horizon in the window; null when it never rises (sets) in it." : ""}`,
        aim: { point: q.aim ?? "center", definition: AIM_DEFINITIONS[q.aim ?? "center"] },
        altitudeType: "azimuth" as const,
        trueLimbAltitude: null,
        refraction: { model: REFRACTION_MODEL, temperatureC: T, pressureHpa: P },
        horizon: hz ? horizonOut(hz) : null,
        geoid: geoidOut,
        ...(q.include && q.include.size ? { include: CONTEXT_CONVENTIONS } : {}),
        ...(q.precision === "compact" ? { precision: COMPACT_PRECISION } : {}),
        ...azimuthRefOut(q),
      },
    },
  }
}
const crossingOut = (
  q: CrossingRequest,
  h: ObserverHeights,
  r: { crossings: ReadonlyArray<CrossingRow> },
  target: Parameters<typeof crossing>[1]["target"],
  limb: Limb,
  profile: HorizonProfile | undefined,
  T: number,
  P: number,
) => {
  const what = q.aim === "litCentroid" ? "lit-area centroid" : limb === "center" ? "centre" : `${limb} limb`
  const trueLimb =
    target.kind === "true"
      ? target.altitude
      : target.kind === "apparent"
        ? target.altitude - refraction(target.altitude, T, P)
        : null
  return {
    body: q.body,
    start: isoMs(q.startMs),
    end: isoMs(q.endMs),
    observer: observerOut(q, h),
    crossings: r.crossings,
    conventions: {
      definition:
        target.kind === "true"
          ? `the ${what}'s true (vacuum) altitude = ${target.altitude}°`
          : target.kind === "apparent"
            ? `the ${what}'s apparent altitude = ${target.altitude}° (the one refraction model, as /v1/position and /v1/day)`
            : `the ${what}'s apparent altitude = the horizon profile's elevation at the body's azimuth (the one refraction model, as /v1/position and /v1/day)`,
      aim: { point: q.aim ?? "center", definition: AIM_DEFINITIONS[q.aim ?? "center"] },
      altitudeType: target.kind,
      trueLimbAltitude: trueLimb,
      refraction: target.kind === "true" ? null : { model: REFRACTION_MODEL, temperatureC: T, pressureHpa: P },
      horizon: profile ? horizonOut({ kind: "profile", profile }) : null,
      geoid: geoidOut,
      ...(q.include && q.include.size ? { include: CONTEXT_CONVENTIONS } : {}),
      ...(q.precision === "compact" ? { precision: COMPACT_PRECISION } : {}),
      ...azimuthRefOut(q),
    },
  }
}
