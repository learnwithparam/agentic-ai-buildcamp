import assert from "node:assert/strict";
import { test } from "node:test";
import { brandName, medicinesOf, TENANTS } from "./users";

// A company's medicines come from the dataset (data/hcp/brands.json), so a third medicine joins its
// company's desk as data, with no change to the code.
test("a medicine added to the brand list joins its company's desk with no code change", () => {
  const brands = {
    brand_one: { name: "One", tenant_id: "pharma_a" },
    brand_two: { name: "Two", tenant_id: "pharma_b" },
    brand_three: { name: "Three", tenant_id: "pharma_b" }
  };
  assert.deepEqual(medicinesOf("pharma_b", brands), ["Two", "Three"]);
  assert.equal(brandName("pharma_b", "brand_three", brands), "Three");
  assert.equal(brandName("pharma_a", "brand_three", brands), undefined, "another company's brand is never named");
});

test("every company's desk lists at least one medicine from the dataset", () => {
  for (const [id, tenant] of Object.entries(TENANTS)) assert.ok(tenant.medicines.length > 0, id);
});
