import { describe, expect, it } from "vitest";
import { loadDataset, validateRows } from "./loader";
import { dishSchema, restaurantSchema } from "./schemas";

describe("dataset loader", () => {
  it("loads and validates all copied JSON files in /data", async () => {
    const dataset = await loadDataset();

    expect(dataset.restaurants.totalRows).toBe(120);
    expect(dataset.restaurants.items).toHaveLength(120);
    expect(dataset.restaurants.failures).toHaveLength(0);

    expect(dataset.dishes.totalRows).toBe(3000);
    expect(dataset.dishes.items).toHaveLength(3000);
    expect(dataset.dishes.failures).toHaveLength(0);

    expect(dataset.intents.totalRows).toBe(40);
    expect(dataset.intents.items).toHaveLength(40);
    expect(dataset.intents.failures).toHaveLength(0);

    expect(dataset.integrity.duplicateRestaurantIds).toEqual([]);
    expect(dataset.integrity.duplicateDishIds).toEqual([]);
    expect(dataset.integrity.duplicateIntentIds).toEqual([]);
    expect(dataset.integrity.orphanDishes).toEqual([]);

    // Reported discrepancy vs data-raw/README.md ("spice_level (1 to 5)")
    expect(dataset.readmeSpecDiscrepancies.dishesWithSpiceLevelZero).toBe(430);
    expect(dataset.readmeSpecDiscrepancies.strictSpiceValidationFailures).toBe(430);
  });

  it("enforces integer rupee pricing and rejects invalid rows", () => {
    const result = validateRows(
      "dishes.json",
      [
        {
          id: "D9999",
          restaurant_id: "R001",
          name: "Float Price Dish",
          veg_type: "veg",
          jain_friendly: true,
          spice_level: 2,
          allergens: [],
          price: 199.5,
          prep_minutes: 15,
          rating: 4.2,
        },
        {
          id: "D9998",
          restaurant_id: "R001",
          name: "Bad Spice Dish",
          veg_type: "veg",
          jain_friendly: false,
          spice_level: 9,
          allergens: ["peanut"],
          price: 199,
          prep_minutes: 15,
          rating: 4.2,
        },
      ],
      dishSchema,
    );

    expect(result.items).toHaveLength(0);
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]?.id).toBe("D9999");
    expect(result.failures[1]?.id).toBe("D9998");
  });

  it("rejects malformed restaurant rows", () => {
    const result = validateRows(
      "restaurants.json",
      [
        {
          id: "BAD",
          name: "",
          city: "Bengaluru",
          cuisine: "South Indian",
          description: "Test",
          lat: 200,
          lng: 77.6,
          rating: 4.2,
          open_hours: "10am-11pm",
          is_open: true,
          price_band: 5,
        },
      ],
      restaurantSchema,
    );

    expect(result.items).toHaveLength(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.issues.length).toBeGreaterThanOrEqual(4);
  });
});
