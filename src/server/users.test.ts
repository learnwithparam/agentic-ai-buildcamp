import assert from "node:assert/strict";
import { test } from "node:test";
import { brandIdOf, brandName, medicinesOf, TENANTS } from "./users";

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

// The label tools find a medicine's documents by its dataset id, never by spelling its name: a
// brand whose id is a code ("brand_x7") is found the same way as "brand_cardionex".
test("a medicine's brand id is read from the brand list, not spelled from its name", () => {
  const brands = { brand_x7: { name: "Xeno-Tab", tenant_id: "pharma_a" } };
  assert.equal(brandIdOf("xeno-tab", brands), "brand_x7");
  assert.equal(brandIdOf(" Xeno-Tab ", brands), "brand_x7");
  assert.equal(brandIdOf("Unknown", brands), undefined, "a medicine nobody sells has no id");
});
