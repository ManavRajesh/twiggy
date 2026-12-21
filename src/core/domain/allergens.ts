import { ALLERGENS, type Allergen } from "../data/schemas";

const CANONICAL_SET = new Set<string>(ALLERGENS);

const ALLERGEN_ALIASES: Record<string, Allergen> = {
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  egg: "egg",
  eggs: "egg",
  gluten: "gluten",
  wheat: "gluten",
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  nut: "tree_nut",
  nuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
  pistachio: "tree_nut",
  pistachios: "tree_nut",
};

export function isCanonicalAllergen(value: string): value is Allergen {
  return CANONICAL_SET.has(value);
}

export function normalizeAllergenTag(raw: string): Allergen | null {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key) {
    return null;
  }
  return ALLERGEN_ALIASES[key] ?? null;
}

export function normalizeAllergens(rawList: string[]): {
  normalized: Allergen[];
  unknown: string[];
} {
  const normalized: Allergen[] = [];
  const seen = new Set<Allergen>();
  const unknown: string[] = [];

  for (const raw of rawList) {
    const mapped = normalizeAllergenTag(raw);
    if (!mapped) {
      unknown.push(raw);
      continue;
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      normalized.push(mapped);
    }
  }

  return { normalized, unknown };
}
