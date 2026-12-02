import type { Prisma } from '@prisma/client'

// ── Public catalogue serializers — privacy hotfix (2026-10-27) ────────────────
// The ONE place that decides what the PUBLIC catalogue may say about an
// establishment's LOCATION. Whitelists, never blacklists: a field that is not
// copied below cannot leave the server, whatever the Prisma query loaded.
//
// • Listing card (GET /api/restaurants): NEVER the street address, NEVER the
//   coordinates. No consumer of the listing reads them (home, search,
//   favourites, affiliate studio and the stellar cards display the CITY and the
//   SERVER-computed distanceKm); serving them let anyone harvest, in one call,
//   the street line + housenumber-precise position of every establishment —
//   including one whose « restaurant address » is somebody's home.
// • Detail (GET /api/restaurants/:id) and the creator page's « servi chez »
//   list (GET /api/creators/public/:slug): the street + coordinates are the
//   click & collect destination of a PUBLISHED establishment (isActive = the
//   admin publication barrier, archivedAt = soft delete). An establishment
//   that is NOT published (onboarding under admin review, paused, archived)
//   never exposes its location publicly. The detail stays readable by id
//   without it (dine-in QR menu, admin « voir la page publique »); ordering is
//   refused server-side anyway (POST /api/orders requires isActive).
// • The consumer's OWN order pass (/api/orders/:id, owner-scoped) is NOT a
//   catalogue surface and keeps the pickup address — untouched here.

/** Published = visible + orderable: admin-published AND not soft-deleted. */
export function isPubliclyListed(r: { isActive: boolean; archivedAt?: Date | null }): boolean {
  return r.isActive === true && (r.archivedAt ?? null) === null
}

export interface PublicRestaurantCardSource {
  id:              string
  name:            string
  coverPhoto:      string | null
  logo:            string | null
  cuisine:         Prisma.JsonValue
  rating:          number | null
  reviewCount:     number
  deliveryTime:    number
  minOrder:        number
  deliveryFee:     number
  deliveryEnabled: boolean
  city:            string
}

export interface PublicRestaurantCard extends PublicRestaurantCardSource {
  distanceKm: number | null
}

/** Listing card — copies ONLY the whitelisted fields (no address, no lat/lng,
 *  no internal flags). `distanceKm` is computed server-side from the
 *  consumer's own position; the establishment's coordinates never leave. */
export function toPublicRestaurantCard(
  row: PublicRestaurantCardSource,
  distanceKm: number | null,
): PublicRestaurantCard {
  return {
    id:              row.id,
    name:            row.name,
    coverPhoto:      row.coverPhoto,
    logo:            row.logo,
    cuisine:         row.cuisine,
    rating:          row.rating,
    reviewCount:     row.reviewCount,
    deliveryTime:    row.deliveryTime,
    minOrder:        row.minOrder,
    deliveryFee:     row.deliveryFee,
    deliveryEnabled: row.deliveryEnabled,
    city:            row.city,
    distanceKm,
  }
}

export interface PublicLocation {
  address: string | null
  lat:     number | null
  lng:     number | null
}

/** Detail location — the pickup destination of a PUBLISHED establishment;
 *  all-null for an unpublished / paused / archived one. */
export function publicLocation(r: {
  isActive:    boolean
  archivedAt?: Date | null
  address:     string
  lat:         number | null
  lng:         number | null
}): PublicLocation {
  if (!isPubliclyListed(r)) return { address: null, lat: null, lng: null }
  return { address: r.address, lat: r.lat, lng: r.lng }
}
