import { AppError } from "@/core/domain/errors";

function parseBooleanParam(key: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new AppError(
    400,
    "VALIDATION_ERROR",
    `Query parameter "${key}" must be true or false`,
  );
}

function parseNumberParam(key: string, value: string): number {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `Query parameter "${key}" must be a valid number`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      `Query parameter "${key}" must be a finite number`,
    );
  }
  return num;
}

export function parseAllergensParam(params: URLSearchParams): string[] {
  const rawValues = params.getAll("excludeAllergens");
  const out: string[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function parseSearchQueryParams(
  params: URLSearchParams,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  const query = params.get("query");
  if (query !== null) result.query = query;

  const cuisine = params.get("cuisine");
  if (cuisine !== null) result.cuisine = cuisine;

  const veg = params.get("veg");
  if (veg !== null) result.veg = parseBooleanParam("veg", veg);

  const jain = params.get("jain");
  if (jain !== null) result.jain = parseBooleanParam("jain", jain);

  const maxPrice = params.get("maxPrice");
  if (maxPrice !== null) result.maxPrice = parseNumberParam("maxPrice", maxPrice);

  const minRating = params.get("minRating");
  if (minRating !== null) {
    result.minRating = parseNumberParam("minRating", minRating);
  }

  const maxEtaMinutes = params.get("maxEtaMinutes");
  if (maxEtaMinutes !== null) {
    result.maxEtaMinutes = parseNumberParam("maxEtaMinutes", maxEtaMinutes);
  }

  const spice = params.get("spice");
  if (spice !== null) result.spice = spice;

  const spiceMin = params.get("spiceMin");
  if (spiceMin !== null) result.spiceMin = parseNumberParam("spiceMin", spiceMin);

  const spiceMax = params.get("spiceMax");
  if (spiceMax !== null) result.spiceMax = parseNumberParam("spiceMax", spiceMax);

  const allergens = parseAllergensParam(params);
  if (allergens.length > 0) result.excludeAllergens = allergens;

  const includeClosed = params.get("includeClosed");
  if (includeClosed !== null) {
    result.includeClosed = parseBooleanParam("includeClosed", includeClosed);
  }

  const sort = params.get("sort");
  if (sort !== null) result.sort = sort;

  const limit = params.get("limit");
  if (limit !== null) result.limit = parseNumberParam("limit", limit);

  return result;
}
