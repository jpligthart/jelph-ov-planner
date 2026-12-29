export type PlaceHit = {
  id: string;
  name: string;
  lat: number;
  lng: number;
  kind: "address" | "stop" | "station" | "other";
  stationCode?: string;
  stopCode?: string;
  city?: string;
};

/** A stop between a leg's origin and destination where the vehicle halts. */
export type PlanStop = {
  name: string;
  arrival?: string;
  departure?: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  cancelled?: boolean;
};

/** A notice from the source, e.g. "Trein rijdt niet" or "Kortere trein". */
export type PlanMessage = {
  text: string;
  /** alert: the trip may not work; warning: it works, but mind this. */
  level: "alert" | "warning" | "info";
};

export type PlanLeg = {
  origin: string;
  destination: string;
  /** Expected times: real-time when known, else the timetable. */
  plannedDeparture?: string;
  plannedArrival?: string;
  /** Timetable times; differ from the expected ones on a delay. */
  scheduledDeparture?: string;
  scheduledArrival?: string;
  modality?: string;
  /** Can't be ridden: cancelled, or it skips where you get on or off. */
  cancelled?: boolean;
  /** Part of the vehicle's route is cancelled, but not where you ride it. */
  partCancelled?: boolean;
  messages?: PlanMessage[];
  /** The change onto this leg can't be made (NS says so, or times overlap). */
  missedConnection?: boolean;
  distanceMeters?: number;
  originTrack?: string;
  destinationTrack?: string;
  scheduledOriginTrack?: string;
  /** Stops in between, in order. */
  stops?: PlanStop[];
  scheduledDestinationTrack?: string;
  /** Route line as an encoded polyline (Transitous legs only). */
  geometry?: { points: string; precision: number };
  originLat?: number;
  originLng?: number;
  destinationLat?: number;
  destinationLng?: number;
};

export type PlanOption = {
  id: string;
  summary: string;
  totalDoorToDoorMinutes: number;
  transitMinutes: number;
  walkMetersOrigin: number;
  walkMetersDestination: number;
  walkMinutesOrigin: number;
  walkMinutesDestination: number;
  transfers: number;
  departure?: string;
  arrival?: string;
  fromStation?: { code: string; name: string; distanceMeters?: number };
  toStation?: { code: string; name: string; distanceMeters?: number };
  /** Source trip status, e.g. NORMAL, CANCELLED, DISRUPTION. */
  status?: string;
  /** The source's main notice for the whole trip. */
  message?: PlanMessage;
  notes: string[];
  legs: PlanLeg[];
};

export type PlanResponse = {
  from: { label: string; lat: number; lng: number; kind?: string };
  to: { label: string; lat: number; lng: number; kind?: string };
  options: PlanOption[];
};

export type PlanRequest = {
  from: string;
  to: string;
  dateTime?: string;
  searchForArrival?: boolean;
  maxWalkMeters?: number;
  maxNearby?: number;
  topK?: number;
  /** Also fetch trips leaving this many minutes before `dateTime`. */
  earlierMinutes?: number;
};

/** Fired when the API says the session is missing or expired. */
export const AUTH_REQUIRED_EVENT = "jelph:auth-required";

async function readError(response: Response): Promise<string> {
  if (response.status === 401) window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  try {
    const data = (await response.json()) as { error?: string };
    if (data.error) return data.error;
  } catch {
    // ignore
  }
  return `Request failed (${response.status})`;
}

export async function planTrip(body: PlanRequest): Promise<PlanResponse> {
  const response = await fetch("/api/plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as PlanResponse;
}

/** Another way to cover the last part of a trip, from the stop you change at. */
export type ConnectionAlternative = {
  id: string;
  departure?: string;
  arrival?: string;
  transfers: number;
  legs: PlanLeg[];
};

export type AlternativesRequest = {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  readyAt: string;
  arrival: string;
  plannedDeparture: string;
  plannedScheduledDeparture?: string;
  plannedModality?: string;
  maxWalkMeters?: number;
};

export async function fetchAlternatives(
  body: AlternativesRequest,
): Promise<ConnectionAlternative[]> {
  const response = await fetch("/api/alternatives", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await readError(response));
  const data = (await response.json()) as { alternatives: ConnectionAlternative[] };
  return data.alternatives ?? [];
}

export async function searchPlaces(query: string, limit = 8): Promise<PlaceHit[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const params = new URLSearchParams({ q, limit: String(limit) });
  const response = await fetch(`/api/places?${params}`);
  if (!response.ok) throw new Error(await readError(response));
  const data = (await response.json()) as { places: PlaceHit[] };
  return data.places ?? [];
}

export type Me = {
  user: { name: string } | null;
  auth: "enabled" | "disabled";
};

export async function fetchMe(): Promise<Me> {
  const response = await fetch("/api/me");
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as Me;
}

export async function login(username: string, password: string): Promise<void> {
  const response = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) throw new Error(await readError(response));
}

export async function logout(): Promise<void> {
  await fetch("/api/logout", { method: "POST" });
}
