import { Fragment, Suspense, lazy, useEffect, useId, useState, type CSSProperties } from "react";
import {
  fetchAlternatives,
  type ConnectionAlternative,
  type PlanLeg,
  type PlanMessage,
  type PlanOption,
} from "./api";
import { BADGE_LABELS, SEARCH_RADIUS_METERS, type Badge } from "./filters";
import {
  buildItinerary,
  type ItineraryItem,
  buildSteps,
  doorArrival,
  doorDeparture,
  formatClock,
  formatDistance,
  formatDuration,
  modalityNl,
  modeKind,
  transfersLabel,
  walkMetersTotal,
  type Step,
} from "./format";
import {
  BoltIcon,
  ChevronIcon,
  ClockIcon,
  MapIcon,
  ModeIcon,
  StarIcon,
  TransferIcon,
  WalkIcon,
} from "./icons";

// MapLibre is large; load it only when someone asks for the map.
const TripMap = lazy(() => import("./TripMap"));

const BADGE_ICONS: Record<Badge, typeof BoltIcon> = {
  recommended: StarIcon,
  fastest: BoltIcon,
  leastWalk: WalkIcon,
  fewestTransfers: TransferIcon,
};

type Props = {
  option: PlanOption;
  fromLabel: string;
  toLabel: string;
  /** Where the trip starts and ends, for the map and backups. */
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  badges: Badge[];
  /** Leaves before the chosen time; says what that gains, e.g. arriving sooner. */
  earlier?: string;
};

/** Proportional bar: one coloured segment per step, gaps are waiting time. */
function Timeline({ steps, start, end }: { steps: Step[]; start?: Date; end?: Date }) {
  const t0 = start?.getTime();
  const t1 = end?.getTime();
  const span = t0 !== undefined && t1 !== undefined ? t1 - t0 : 0;

  if (!span || span <= 0) {
    const total = steps.reduce((sum, s) => sum + Math.max(1, s.minutes), 0);
    return (
      <div className="timeline" aria-hidden="true">
        {steps.map((s, i) => (
          <span
            key={i}
            className={`seg mode-${s.kind}`}
            style={{ flexGrow: Math.max(1, s.minutes) / total } as CSSProperties}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="timeline timeline--abs" aria-hidden="true">
      {steps.map((s, i) => {
        const a = s.start?.getTime() ?? t0!;
        const b = s.end?.getTime() ?? a;
        const left = Math.max(0, ((a - t0!) / span) * 100);
        const width = Math.max(2, ((b - a) / span) * 100);
        return (
          <span
            key={i}
            className={`seg mode-${s.kind}`}
            style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
          />
        );
      })}
    </div>
  );
}

/**
 * A time as the NS app shows it: the timetable time, plus how many minutes
 * late it runs ("10:15 +4"). `at` is the expected time.
 */
function Clock({ at, delay, label }: { at?: Date; delay: number; label?: string }) {
  const prefix = label ? `${label} ` : "";
  if (!at || delay <= 0) {
    return <span aria-label={label ? `${prefix}${formatClock(at)}` : undefined}>{formatClock(at)}</span>;
  }
  const scheduled = new Date(at.getTime() - delay * 60000);
  return (
    <span
      aria-label={`${prefix}${formatClock(scheduled)}, ${delay} min vertraagd, nu ${formatClock(at)}`}
    >
      {formatClock(scheduled)}
      <span className="delay" aria-hidden="true">
        +{delay}
      </span>
    </span>
  );
}

function StopTime({
  arrive,
  depart,
  arriveDelay,
  departDelay,
}: {
  arrive?: Date;
  depart?: Date;
  arriveDelay: number;
  departDelay: number;
}) {
  const both = arrive && depart && formatClock(arrive) !== formatClock(depart);
  if (both) {
    return (
      <span className="it-time">
        <span className="it-time-sub">
          <Clock at={arrive} delay={arriveDelay} label="aankomst" />
        </span>
        <Clock at={depart} delay={departDelay} label="vertrek" />
      </span>
    );
  }
  return (
    <span className="it-time">
      {depart ? <Clock at={depart} delay={departDelay} /> : <Clock at={arrive} delay={arriveDelay} />}
    </span>
  );
}

/** Rail paint for the piece of line belonging to an item. */
function railPaint(item?: ItineraryItem): string {
  if (!item || item.type === "stop") return "transparent";
  if (item.type === "wait") return "var(--line-strong)";
  if (item.step.kind === "walk") {
    return "repeating-linear-gradient(to bottom, var(--mode-walk) 0 3px, transparent 3px 7px)";
  }
  return `var(--mode-${item.step.kind})`;
}

/**
 * What NS says about a ride, under it on the rail: "Rijdt niet", a shorter
 * train, or a train that skips part of its route but not your part.
 */
function RideNotices({ step }: { step: Step }) {
  const notices: PlanMessage[] = [...(step.messages ?? [])];
  if (step.partCancelled) {
    notices.push({ text: "Rijdt niet op de hele route; jouw deel rijdt wel", level: "warning" });
  }
  if (notices.length === 0) return null;
  return (
    <li className={`it-row it-move it-notices mode-${step.kind}`}>
      <span className="it-time" />
      <span className="it-rail" aria-hidden="true" />
      <ul className="it-notice-list">
        {notices.map((n, i) => (
          <li key={i} className={`trip-notice is-${n.level}`}>
            {n.text}
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * The notice for the card's head: NS's main one for the trip, else the
 * first ride notice that matters. Plain info stays inside the trip.
 */
function headNotice(option: PlanOption): PlanMessage | undefined {
  if (option.message) return option.message;
  for (const leg of option.legs) {
    const notice = leg.messages?.find((m) => m.level !== "info");
    if (notice) return notice;
  }
  return undefined;
}

/** Stops are dots, moves are the line between them, waits sit at a stop. */
function Itinerary({ id, steps }: { id: string; steps: Step[] }) {
  const items = buildItinerary(steps);
  // Rides whose stops in between are shown, by item index.
  const [openRides, setOpenRides] = useState<ReadonlySet<number>>(() => new Set());
  const toggleRide = (i: number) =>
    setOpenRides((open) => {
      const next = new Set(open);
      if (!next.delete(i)) next.add(i);
      return next;
    });
  return (
    <ol className="itinerary" id={id}>
      {items.map((item, i) => {
        if (item.type === "stop") {
          return (
            <li
              key={i}
              className={`it-row it-stop it-stop--${item.role}`}
              style={
                {
                  // The line runs through the dot in the colours on either side.
                  "--above": railPaint(items[i - 1]),
                  "--below": railPaint(items[i + 1]),
                } as CSSProperties
              }
            >
              <StopTime
                arrive={item.arrive}
                depart={item.depart}
                arriveDelay={item.arriveDelay}
                departDelay={item.departDelay}
              />
              <span className="it-rail" aria-hidden="true">
                <span className="it-dot" />
              </span>
              <span className="it-name">
                {item.name}
                {item.detail ? (
                  <span className={`it-kind${item.trackWas ? " is-changed" : ""}`}>
                    {item.detail}
                    {item.trackWas ? ` (was ${item.trackWas})` : null}
                  </span>
                ) : null}
              </span>
            </li>
          );
        }
        if (item.type === "wait") {
          return (
            <li
              key={i}
              className={`it-row it-wait${item.tight ? " is-tight" : ""}${item.missed ? " is-missed" : ""}`}
            >
              <span className="it-time" />
              <span className="it-rail" aria-hidden="true" />
              <span className="it-note">
                <ClockIcon size={14} />
                {item.missed
                  ? "Overstap niet haalbaar"
                  : item.tight
                    ? item.minutes > 0
                      ? `Krappe overstap: ${item.minutes} min`
                      : "Krappe overstap"
                    : `${formatDuration(item.minutes)} overstaptijd`}
              </span>
            </li>
          );
        }
        const s = item.step;
        const walk = s.kind === "walk";
        const stops = walk ? [] : (s.stops ?? []);
        const showStops = stops.length > 0 && openRides.has(i);
        return (
          <Fragment key={i}>
            <li
              className={`it-row it-move mode-${s.kind}${s.cancelled ? " is-cancelled" : ""}${stops.length > 0 ? " has-stops" : ""}`}
              // The whole row opens the stops, a bigger target than the text;
              // the button inside keeps it reachable by keyboard.
              onClick={stops.length > 0 ? () => toggleRide(i) : undefined}
            >
              <span className="it-time" />
              <span className="it-rail" aria-hidden="true" />
              <span className="it-note">
                <ModeIcon kind={s.kind} size={14} />
                {walk ? (
                  <span>
                    {formatDuration(s.minutes)} lopen
                    {item.toward ? ` ${item.toward}` : ""}
                    {s.meters ? ` · ${formatDistance(s.meters)}` : ""}
                  </span>
                ) : (
                  <span>
                    <strong>{s.label}</strong> → {s.destination}
                    <span className="it-meta"> · {formatDuration(s.minutes)}</span>
                  </span>
                )}
                {s.cancelled ? <span className="fact-alert">Vervalt</span> : null}
                {stops.length > 0 ? (
                  <button
                    type="button"
                    className="it-stops-toggle"
                    aria-expanded={showStops}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleRide(i);
                    }}
                  >
                    {stops.length === 1 ? "1 tussenstop" : `${stops.length} tussenstops`}
                    <ChevronIcon size={13} />
                  </button>
                ) : null}
              </span>
            </li>
            {!walk ? <RideNotices step={s} /> : null}
            {showStops
              ? stops.map((stop, j) => {
                  // One time per stop, when it leaves again; a longer halt is
                  // mentioned, as that's when you could stretch your legs.
                  const dwell =
                    stop.arrive && stop.depart
                      ? Math.round((stop.depart.getTime() - stop.arrive.getTime()) / 60000)
                      : 0;
                  return (
                    <li
                      key={`${i}-${j}`}
                      className={`it-row it-move it-via mode-${s.kind}${j === 0 ? " it-via--first" : ""}${j === stops.length - 1 ? " it-via--last" : ""}${stop.cancelled ? " is-cancelled" : ""}`}
                    >
                      <span className="it-time">
                        {stop.depart ? (
                          <Clock at={stop.depart} delay={stop.departDelay} label="vertrek" />
                        ) : (
                          <Clock at={stop.arrive} delay={stop.arriveDelay} label="aankomst" />
                        )}
                      </span>
                      <span className="it-rail" aria-hidden="true">
                        <span className="it-dot" />
                      </span>
                      <span className="it-via-name">
                        {stop.name}
                        {dwell >= 2 ? <span className="it-meta">· {dwell} min stop</span> : null}
                        {stop.cancelled ? <span className="fact-alert">Vervalt</span> : null}
                      </span>
                    </li>
                  );
                })
              : null}
          </Fragment>
        );
      })}
    </ol>
  );
}

type Connection = {
  /** Where you get off before the last vehicle, e.g. "Eindhoven". */
  stop: string;
  lat: number;
  lng: number;
  readyAt: string;
  /** Departure of the last vehicle — backups must leave after this. */
  plannedDeparture: string;
  /** Its timetable departure, to recognise it whatever its delay. */
  plannedScheduledDeparture?: string;
  /** Modality of that vehicle, e.g. "BUS 318". */
  plannedModality?: string;
  /** The change can't be made, e.g. because the train before runs late. */
  missed: boolean;
};

/**
 * The last change onto a vehicle: missing it is what a delay usually costs
 * you, so that is where a backup helps. Null for direct trips.
 */
function lastConnection(legs: PlanLeg[]): Connection | null {
  const rides = legs.filter((l) => modeKind(l.modality) !== "walk");
  if (rides.length < 2) return null;
  const before = rides[rides.length - 2]!;
  const last = rides[rides.length - 1]!;
  const lat = before.destinationLat ?? last.originLat;
  const lng = before.destinationLng ?? last.originLng;
  if (
    lat === undefined ||
    lng === undefined ||
    !before.plannedArrival ||
    !last.plannedDeparture
  ) {
    return null;
  }
  return {
    stop: before.destination,
    lat,
    lng,
    readyAt: before.plannedArrival,
    plannedDeparture: last.plannedDeparture,
    plannedScheduledDeparture: last.scheduledDeparture,
    plannedModality: last.modality,
    missed: last.missedConnection === true,
  };
}

/**
 * Backups for the last connection, shown only inside an opened trip. When
 * that connection can't be made, the card opens with them by itself.
 */
function Alternatives({
  connection,
  alternatives,
  planned,
}: {
  connection: Connection;
  alternatives: ConnectionAlternative[];
  planned?: Date;
}) {
  return (
    <section
      className={`alts${connection.missed ? " is-missed" : ""}`}
      aria-label="Andere aansluitingen"
    >
      <h4 className="alts-title">
        {connection.missed
          ? `Aansluiting in ${connection.stop} niet haalbaar. Zo kom je er wel:`
          : `Mis je de aansluiting in ${connection.stop}?`}
      </h4>
      <ul className="alts-list">
        {alternatives.map((alt) => {
          const rides = alt.legs.filter((l) => modeKind(l.modality) !== "walk");
          const arrive = alt.arrival ? new Date(alt.arrival) : undefined;
          const later =
            planned && arrive ? Math.round((arrive.getTime() - planned.getTime()) / 60000) : 0;
          // Expected times only, delays already included: a backup is about
          // when it really goes, and a second kind of "+" next to "later"
          // would make the row hard to read.
          return (
            <li key={alt.id} className="alt">
              <span className="alt-times">
                {formatClock(alt.departure)} → {formatClock(arrive)}
              </span>
              <span className="mode-chips">
                {rides.map((leg, i) => {
                  const kind = modeKind(leg.modality);
                  return (
                    <span key={i} className={`mode-chip mode-${kind}`}>
                      <ModeIcon kind={kind} size={14} />
                      {modalityNl(leg.modality)}
                    </span>
                  );
                })}
              </span>
              {later > 0 ? <span className="alt-later">{formatDuration(later)} later</span> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function OptionCard({
  option,
  fromLabel,
  toLabel,
  origin,
  destination,
  badges,
  earlier,
}: Props) {
  const connection = lastConnection(option.legs);
  // Open from the start when the last change fails: the way out is the news.
  const [open, setOpen] = useState(() => connection?.missed === true);
  const detailsId = useId();
  const [alternatives, setAlternatives] = useState<ConnectionAlternative[] | null>(null);
  const [showMap, setShowMap] = useState(false);

  const steps = buildSteps(option, fromLabel, toLabel);
  const depart = doorDeparture(option);
  const arrive = doorArrival(option);
  const walk = walkMetersTotal(option);
  const transit = steps.filter((s) => s.kind !== "walk");
  const cancelled = option.legs.some((l) => l.cancelled);
  const missed = option.legs.some((l) => l.missedConnection);
  const notice = headNotice(option);

  // New times after a refresh: look the backups up again when needed.
  useEffect(() => setAlternatives(null), [option]);

  // Looked up once, the first time the trip is opened. Failures just show
  // nothing: the backup is a nice-to-have, not part of the trip.
  const wantAlternatives = open && connection !== null && alternatives === null;
  useEffect(() => {
    if (!wantAlternatives || !connection || !arrive) return;
    let current = true;
    fetchAlternatives({
      fromLat: connection.lat,
      fromLng: connection.lng,
      toLat: destination.lat,
      toLng: destination.lng,
      readyAt: connection.readyAt,
      arrival: arrive.toISOString(),
      plannedDeparture: connection.plannedDeparture,
      plannedScheduledDeparture: connection.plannedScheduledDeparture,
      plannedModality: connection.plannedModality,
      maxWalkMeters: SEARCH_RADIUS_METERS,
    })
      .catch(() => [])
      .then((list) => current && setAlternatives(list));
    return () => {
      current = false;
    };
  }, [wantAlternatives]);

  return (
    <li
      className={`option${open ? " is-open" : ""}${cancelled ? " is-cancelled" : ""}${earlier ? " option--earlier" : ""}`}
    >
      <button
        type="button"
        className="option-head"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen((v) => !v)}
      >
        {earlier ? (
          <span className="badges">
            <span className="badge badge--earlier">
              <ClockIcon size={13} strokeWidth={2.5} />
              {earlier}
            </span>
          </span>
        ) : null}
        {badges.length > 0 ? (
          <span className="badges">
            {badges.map((b) => {
              const Icon = BADGE_ICONS[b];
              return (
                <span key={b} className={`badge badge--${b}`}>
                  <Icon size={13} strokeWidth={2.5} />
                  {BADGE_LABELS[b]}
                </span>
              );
            })}
          </span>
        ) : null}

        <span className="option-top">
          <span className="option-times">
            <span className="clock">
              <Clock at={depart} delay={transit[0]?.departDelay ?? 0} label="vertrek" />
            </span>
            <span className="time-arrow" aria-hidden="true" />
            <span className="clock">
              <Clock at={arrive} delay={transit[transit.length - 1]?.arriveDelay ?? 0} label="aankomst" />
            </span>
          </span>
          <span className="option-duration">
            {formatDuration(option.totalDoorToDoorMinutes)}
          </span>
        </span>

        <Timeline steps={steps} start={depart} end={arrive} />

        <span className="option-bottom">
          <span className="mode-chips">
            {transit.length === 0 ? (
              <span className="mode-chip mode-walk">
                <WalkIcon size={14} /> Lopen
              </span>
            ) : (
              transit.map((s, i) => (
                <span key={i} className={`mode-chip mode-${s.kind}`}>
                  <ModeIcon kind={s.kind} size={14} />
                  {s.label}
                </span>
              ))
            )}
          </span>
          <span className="option-facts">
            <span>{transfersLabel(option.transfers)}</span>
            {walk >= 50 ? (
              <span className="fact-walk">
                <WalkIcon size={14} />
                {formatDistance(walk)}
              </span>
            ) : null}
            {cancelled ? <span className="fact-alert">Rit vervalt</span> : null}
            {missed && !cancelled ? (
              <span className="fact-alert">Overstap niet haalbaar</span>
            ) : null}
          </span>
          <ChevronIcon size={18} className="option-chevron" />
        </span>
        {notice ? (
          <span className={`trip-notice option-notice is-${notice.level}`}>{notice.text}</span>
        ) : null}
      </button>

      {open ? <Itinerary id={detailsId} steps={steps} /> : null}
      {open ? (
        <div className="map-toggle">
          <button
            type="button"
            className="map-toggle-button"
            aria-expanded={showMap}
            onClick={() => setShowMap((v) => !v)}
          >
            <MapIcon size={16} />
            {showMap ? "Verberg kaart" : "Toon op kaart"}
          </button>
          {showMap ? (
            <Suspense fallback={<div className="trip-map is-loading">Kaart laden…</div>}>
              <TripMap option={option} from={origin} to={destination} />
            </Suspense>
          ) : null}
        </div>
      ) : null}
      {open && connection && alternatives && alternatives.length > 0 ? (
        <Alternatives connection={connection} alternatives={alternatives} planned={arrive} />
      ) : null}
    </li>
  );
}
