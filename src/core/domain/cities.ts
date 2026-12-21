export interface CityCentre {
  city: SupportedCity;
  address: string;
  lat: number;
  lng: number;
}

export const SUPPORTED_CITIES = [
  "Bengaluru",
  "Chennai",
  "Delhi",
  "Hyderabad",
  "Mumbai",
  "Pune",
] as const;

export type SupportedCity = (typeof SUPPORTED_CITIES)[number];

export const CITY_CENTRES: Record<SupportedCity, CityCentre> = {
  Bengaluru: {
    city: "Bengaluru",
    address: "MG Road, Bengaluru City Centre, Karnataka",
    lat: 12.9716,
    lng: 77.5946,
  },
  Chennai: {
    city: "Chennai",
    address: "Anna Salai, Chennai City Centre, Tamil Nadu",
    lat: 13.0827,
    lng: 80.2707,
  },
  Delhi: {
    city: "Delhi",
    address: "Connaught Place, New Delhi, Delhi",
    lat: 28.6139,
    lng: 77.209,
  },
  Hyderabad: {
    city: "Hyderabad",
    address: "Abids, Hyderabad City Centre, Telangana",
    lat: 17.385,
    lng: 78.4867,
  },
  Mumbai: {
    city: "Mumbai",
    address: "Dadar, Mumbai City Centre, Maharashtra",
    lat: 19.076,
    lng: 72.8777,
  },
  Pune: {
    city: "Pune",
    address: "Shivajinagar, Pune City Centre, Maharashtra",
    lat: 18.5204,
    lng: 73.8567,
  },
};

export function resolveCityCentre(rawCity: string): CityCentre | null {
  const normalized = rawCity.trim().toLowerCase();
  const match = SUPPORTED_CITIES.find(
    (city) => city.toLowerCase() === normalized,
  );
  return match ? CITY_CENTRES[match] : null;
}
