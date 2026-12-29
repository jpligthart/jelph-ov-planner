import type { TripLegSummary } from "../ns/types.js";
import type { TransitousClient } from "../transitous/client.js";

export type ConnectionQuery = {
  /** The stop where you change onto the last part of the trip. */
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  /** When you are at that stop: the arrival of the vehicle before it. */
  readyAt: string;
  /**
   * Door arrival of the full trip. Used as a fallback when the planned
   * connection departure is missing or unparseable.
   */
  arrival: string;
  /** Departure of the planned last vehicle — backups must not be that ride. */
  plannedDeparture?: string;
  /**
   * Its timetable departure. Unlike the expected time it doesn't move with a
   * delay, so it still identifies the same vehicle when the delay changed
   * between planning and looking up backups.
   */
  plannedScheduledDeparture?: string;
  /** Modality of that vehicle, e.g. "BUS 318", for duplicate detection. */
  plannedModality?: string;
  maxWalkMeters?: number;
  limit?: number;
};

export type ConnectionAlternative = {
  id: string;
  /** Departure of the first vehicle, not of the short walk to its stop. */
  departure?: string;
  arrival?: string;
  transfers: number;
  legs: TripLegSummary[];
};

const WALK_LEG_RE = /^walk/i;

/** Walking from the platform to another stop at the same station. */
const STATION_WALK_METERS = 500;

const MINUTE_MS = 60_000;

function sameLine(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

function clockMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS);
}

/**
 * True when this ride is the planned connection (or leaves too early to be a
 * backup for missing it). The same vehicle is the same line at the same
 * timetable minute: expected times shift with a delay, timetable times don't.
 * Leaving too early uses expected times, as that is what you can still catch.
 */
function isPlannedOrEarlier(
  ride: TripLegSummary,
  plannedDepMs: number,
  plannedScheduledMs: number,
  plannedModality?: string,
): boolean {
  const depMs = ride.plannedDeparture ? Date.parse(ride.plannedDeparture) : NaN;
  if (!Number.isFinite(depMs)) return true;
  const scheduledMs = ride.scheduledDeparture ? Date.parse(ride.scheduledDeparture) : depMs;
  const plannedMs = Number.isFinite(plannedScheduledMs) ? plannedScheduledMs : plannedDepMs;
  if (
    sameLine(ride.modality, plannedModality) &&
    clockMinute(Number.isFinite(scheduledMs) ? scheduledMs : depMs) === clockMinute(plannedMs)
  ) {
    return true;
  }
  return clockMinute(depMs) < clockMinute(plannedDepMs);
}

/**
 * Other ways to cover the last part of a trip from the stop you change at,
 * e.g. another bus line or the next one, as a backup when a delay makes you
 * miss the planned connection. The planned connection itself is left out.
 */
export async function findConnectionAlternatives(
  transitous: TransitousClient,
  query: ConnectionQuery,
): Promise<ConnectionAlternative[]> {
  const limit = query.limit ?? 3;
  const itineraries = await transitous.plan({
    fromLat: query.fromLat,
    fromLng: query.fromLng,
    toLat: query.toLat,
    toLng: query.toLng,
    dateTime: query.readyAt,
    maxStartWalkMeters: STATION_WALK_METERS,
    maxWalkMeters: query.maxWalkMeters,
    // Ask for extras: the earliest hits are often the planned connection
    // (and near-duplicates), which we drop below.
    numItineraries: limit + 6,
  });

  const plannedDepMs = query.plannedDeparture
    ? Date.parse(query.plannedDeparture)
    : NaN;
  const plannedScheduledMs = query.plannedScheduledDeparture
    ? Date.parse(query.plannedScheduledDeparture)
    : NaN;
  const plannedArrivalMs = Date.parse(query.arrival);
  const alternatives: ConnectionAlternative[] = [];
  for (const item of itineraries) {
    const ride = item.trip.legs.find((l) => !WALK_LEG_RE.test(l.modality ?? ""));
    if (!ride) continue;

    if (Number.isFinite(plannedDepMs)) {
      if (isPlannedOrEarlier(ride, plannedDepMs, plannedScheduledMs, query.plannedModality)) {
        continue;
      }
    } else {
      // Fallback when departure is missing: only later door arrivals count.
      const arrivalMs = item.endTime ? Date.parse(item.endTime) : NaN;
      if (!(arrivalMs - plannedArrivalMs >= MINUTE_MS)) continue;
    }

    alternatives.push({
      id: item.id,
      departure: ride.plannedDeparture,
      arrival: item.endTime,
      transfers: item.transfers,
      legs: item.trip.legs,
    });
    if (alternatives.length >= limit) break;
  }
  return alternatives;
}
