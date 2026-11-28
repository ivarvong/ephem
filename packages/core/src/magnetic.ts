// azimuthRef=magnetic (issue #3): every azimuth a response reports gets a sibling azimuthMagnetic, the same direction as a
// compass bearing. The declination is WMM2025's at that result's own observer and own instant, exactly as /v1/magnetic
// evaluates it (lat, lon, ellipsoid height, decimal year), so azimuthMagnetic = azimuth − /v1/magnetic's declination for the
// same place and time, wrapped to [0, 360). In a compass blackout zone the bearing is null, never a number that looks usable.
// Server-side only: the browser bundle (browser.ts) carries no WMM.
import { compassZone, COMPASS_ZONES, decimalYear, wmm } from "./wmm.ts"

export type AzimuthRef = "true" | "magnetic"

/** A place and time to evaluate the declination at: geodetic degrees, metres above the WGS-84 ellipsoid, UTC ms. */
export interface MagneticAt {
  readonly lat: number
  readonly lon: number
  readonly heightEllipsoid: number
  readonly utcMs: number
}

const wrap360 = (x: number) => {
  const w = ((x % 360) + 360) % 360
  return w === 360 ? 0 : w
}

/** The true azimuth as a magnetic bearing at that place and time; null in WMM2025's blackout zone (H < 2000 nT). */
export const magneticAzimuth = (azimuthTrue: number, at: MagneticAt): number | null => {
  const m = wmm(at.lat, at.lon, at.heightEllipsoid / 1000, decimalYear(at.utcMs))
  return compassZone(m.h) === "blackout" ? null : wrap360(azimuthTrue - m.declination)
}

/** conventions.azimuthRef, present only with azimuthRef=magnetic (without it every response is unchanged). */
export const AZIMUTH_REF_CONVENTIONS =
  `azimuthRef=magnetic: next to every azimuth (degrees true) is azimuthMagnetic, the same direction as a compass bearing: azimuth − declination, wrapped to [0, 360). The declination is WMM2025's (east positive) at that result's own observer (lat, lon, ellipsoid height) and own instant, as /v1/magnetic gives for the same place and time. azimuthMagnetic is null where WMM2025's compass zone is blackout (horizontal intensity H < ${COMPASS_ZONES.blackoutBelowNt} nT, around the dip poles): the declination is unreliable and a compass does not work there. WMM2025 is valid 2025.0–2030.0; outside it the secular variation is extrapolated (/v1/magnetic's inValidityWindow). Rates and every other field are unchanged.` as const

/** Copy of `o` with `key` inserted right after `after` (field order is part of the response). */
export const insertAfter = <O extends object, K extends string, V>(
  o: O,
  after: keyof O & string,
  key: K,
  value: V,
): O & Record<K, V> => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    out[k] = v
    if (k === after) out[key] = value
  }
  return out as O & Record<K, V>
}

/** `o` (with a true `azimuth`) plus azimuthMagnetic right after it, at `at`. */
export const withMagnetic = <O extends { azimuth: number }>(o: O, at: MagneticAt) =>
  insertAfter(o, "azimuth", "azimuthMagnetic", magneticAzimuth(o.azimuth, at))
