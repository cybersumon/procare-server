import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  canTransitionDiagnosticBooking,
  computeDiagnosticBookingPrice,
  DIAGNOSTIC_BOOKING_STATUSES,
  DIAGNOSTIC_CATEGORIES,
  DIAGNOSTIC_CATEGORY_LABELS,
  diagnosticBookingCancelSchema,
  diagnosticBookingCreateSchema,
  diagnosticBookingStatusSchema,
  diagnosticServiceListQuerySchema,
  diagnosticServiceSchema,
  diagnosticServiceUpdateSchema,
  generateDiagnosticReference,
  isHomeCollectionEligible,
  serializeDiagnosticBooking,
  serializeDiagnosticService,
} from "../src/lib/diagnostic-services.js";

test("diagnostic service schema validates categories, pricing and home collection rules", () => {
  const valid = {
    name: "Complete Blood Count (CBC)",
    category: "hematology",
    price: 500,
    homeCollectionAvailable: false,
    isActive: true,
  };
  assert.equal(diagnosticServiceSchema.safeParse(valid).success, true);

  // সব category অনুমোদিত।
  for (const category of DIAGNOSTIC_CATEGORIES) {
    assert.equal(
      diagnosticServiceSchema.safeParse({ ...valid, category }).success,
      true,
      `category ${category} must be accepted`,
    );
    assert.ok(DIAGNOSTIC_CATEGORY_LABELS[category], `label for ${category} must exist`);
  }
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, category: "astrology" }).success, false);

  // Price সীমা।
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, price: 0 }).success, false);
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, price: -100 }).success, false);
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, price: 600_000 }).success, false);

  // Home collection চালু হলে charge বাধ্যতামূলক।
  assert.equal(
    diagnosticServiceSchema.safeParse({ ...valid, homeCollectionAvailable: true }).success,
    false,
  );
  assert.equal(
    diagnosticServiceSchema.safeParse({
      ...valid,
      homeCollectionAvailable: true,
      homeCollectionCharge: 150,
    }).success,
    true,
  );

  // Client অতিরিক্ত field পাঠাতে পারবে না।
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, facilityId: "x" }).success, false);
  assert.equal(diagnosticServiceSchema.safeParse({ ...valid, createdBy: "x" }).success, false);

  // Update schema খালি হতে পারবে না।
  assert.equal(diagnosticServiceUpdateSchema.safeParse({}).success, false);
  assert.equal(diagnosticServiceUpdateSchema.safeParse({ price: 700 }).success, true);
});

test("diagnostic booking price is server-controlled and never trusts client input", () => {
  const service = {
    price: 800,
    homeCollectionAvailable: true,
    homeCollectionCharge: 200,
  };

  // Facility visit — শুধু service price।
  assert.deepEqual(computeDiagnosticBookingPrice(service, "facility_visit"), {
    price: 800,
    collectionCharge: 0,
    total: 800,
  });

  // Home collection — charge যোগ হয়।
  assert.deepEqual(computeDiagnosticBookingPrice(service, "home_collection"), {
    price: 800,
    collectionCharge: 200,
    total: 1000,
  });

  // Home collection অনুমোদিত না হলে null।
  assert.equal(
    computeDiagnosticBookingPrice({ ...service, homeCollectionAvailable: false }, "home_collection"),
    null,
  );
  // Charge না থাকলে null।
  assert.equal(
    computeDiagnosticBookingPrice({ ...service, homeCollectionCharge: undefined }, "home_collection"),
    null,
  );
  // Invalid price — null।
  assert.equal(computeDiagnosticBookingPrice({ price: 0 }, "facility_visit"), null);
  assert.equal(computeDiagnosticBookingPrice({ price: "free" }, "facility_visit"), null);
});

test("home collection eligibility requires both service flag and valid charge", () => {
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: true, homeCollectionCharge: 100 }, "home_collection"), true);
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: true, homeCollectionCharge: 0 }, "home_collection"), true);
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: false, homeCollectionCharge: 100 }, "home_collection"), false);
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: true }, "home_collection"), false);
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: true, homeCollectionCharge: -5 }, "home_collection"), false);
  // Facility visit সবসময় অনুমোদিত।
  assert.equal(isHomeCollectionEligible({ homeCollectionAvailable: false }, "facility_visit"), true);
});

test("diagnostic booking status transitions are explicit and reject invalid moves", () => {
  assert.equal(canTransitionDiagnosticBooking("requested", "confirmed"), true);
  assert.equal(canTransitionDiagnosticBooking("requested", "cancelled"), true);
  assert.equal(canTransitionDiagnosticBooking("confirmed", "collection_scheduled"), true);
  assert.equal(canTransitionDiagnosticBooking("collection_scheduled", "sample_collected"), true);
  assert.equal(canTransitionDiagnosticBooking("collection_scheduled", "collection_failed"), true);
  assert.equal(canTransitionDiagnosticBooking("sample_collected", "processing"), true);
  assert.equal(canTransitionDiagnosticBooking("processing", "report_ready"), true);
  assert.equal(canTransitionDiagnosticBooking("collection_failed", "collection_scheduled"), true);

  // অবৈধ transition।
  assert.equal(canTransitionDiagnosticBooking("requested", "report_ready"), false);
  assert.equal(canTransitionDiagnosticBooking("requested", "processing"), false);
  assert.equal(canTransitionDiagnosticBooking("confirmed", "report_ready"), false);
  assert.equal(canTransitionDiagnosticBooking("report_ready", "cancelled"), false);
  assert.equal(canTransitionDiagnosticBooking("cancelled", "confirmed"), false);
  assert.equal(canTransitionDiagnosticBooking("processing", "cancelled"), false);
  assert.equal(canTransitionDiagnosticBooking(undefined, "confirmed"), false);
  assert.equal(canTransitionDiagnosticBooking("unknown", "confirmed"), false);

  // সব status schema-তে অনুমোদিত।
  for (const status of DIAGNOSTIC_BOOKING_STATUSES) {
    assert.equal(diagnosticBookingStatusSchema.safeParse({ status }).success, true);
  }
  assert.equal(diagnosticBookingStatusSchema.safeParse({ status: "teleported" }).success, false);
});

test("diagnostic booking schema requires collection address for home collection", () => {
  const serviceId = String(new ObjectId());
  const base = {
    serviceId,
    localDate: "2026-12-28",
    start: "09:00",
    collectionMode: "facility_visit",
  };
  assert.equal(diagnosticBookingCreateSchema.safeParse(base).success, true);

  // Home collection — address ছাড়া প্রত্যাখ্যাত।
  assert.equal(
    diagnosticBookingCreateSchema.safeParse({ ...base, collectionMode: "home_collection" }).success,
    false,
  );
  assert.equal(
    diagnosticBookingCreateSchema.safeParse({
      ...base,
      collectionMode: "home_collection",
      collectionAddress: "House 12, Road 5, Dhanmondi, Dhaka",
    }).success,
    true,
  );

  // Client দাম দিতে পারবে না।
  assert.equal(diagnosticBookingCreateSchema.safeParse({ ...base, price: 1 }).success, false);
  assert.equal(diagnosticBookingCreateSchema.safeParse({ ...base, total: 1 }).success, false);
  assert.equal(diagnosticBookingCreateSchema.safeParse({ ...base, status: "confirmed" }).success, false);

  // Invalid date/time।
  assert.equal(diagnosticBookingCreateSchema.safeParse({ ...base, localDate: "28-12-2026" }).success, false);
  assert.equal(diagnosticBookingCreateSchema.safeParse({ ...base, start: "9:00" }).success, false);

  assert.equal(diagnosticBookingCancelSchema.safeParse({}).success, true);
  assert.equal(diagnosticBookingCancelSchema.safeParse({ reason: "Changed plan" }).success, true);
});

test("diagnostic list query validates pagination, category and sort allowlist", () => {
  assert.equal(diagnosticServiceListQuerySchema.safeParse({}).success, true);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ category: "radiology" }).success, true);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ category: "astrology" }).success, false);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ sort: "$where" }).success, false);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ sort: "price_asc" }).success, true);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(diagnosticServiceListQuerySchema.safeParse({ facilityId: "bad" }).success, false);
});

test("diagnostic serializers expose only safe fields", () => {
  const facilityId = new ObjectId();
  const service = serializeDiagnosticService({
    _id: new ObjectId(),
    facilityId,
    name: "Lipid Profile",
    category: "biochemistry",
    price: 900,
    homeCollectionAvailable: true,
    homeCollectionCharge: 150,
    isActive: true,
    createdBy: new ObjectId(),
    updatedBy: new ObjectId(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.equal(service.facilityId, String(facilityId));
  assert.equal(service.categoryLabel, "Biochemistry");
  assert.equal("createdBy" in service, false);
  assert.equal("updatedBy" in service, false);

  const booking = serializeDiagnosticBooking({
    _id: new ObjectId(),
    reference: generateDiagnosticReference(),
    serviceId: new ObjectId(),
    facilityId,
    patientId: new ObjectId(),
    serviceName: "Lipid Profile",
    category: "biochemistry",
    facilityName: "Test Diagnostic Center",
    facilityAddress: "1 Road",
    facilityCity: "Dhaka",
    price: 900,
    collectionMode: "home_collection",
    collectionCharge: 150,
    collectionAddress: "House 12, Road 5, Dhanmondi",
    localDate: "2026-12-28",
    start: "09:00",
    status: "requested",
    statusHistory: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.equal(booking.collectionCharge, 150);
  assert.equal(booking.status, "requested");
  assert.match(booking.reference, /^PRC-DIA-[0-9A-F]{8}$/);
});

test("diagnostic reference format is stable and unique", () => {
  const first = generateDiagnosticReference();
  const second = generateDiagnosticReference();
  assert.match(first, /^PRC-DIA-[0-9A-F]{8}$/);
  assert.notEqual(first, second);
});

test("diagnostic endpoints require authentication where appropriate", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const fakeId = "507f1f77bcf86cd799439011";

  // Public discovery — auth ছাড়াই 200।
  const categories = await fetch(`${baseUrl}/api/diagnostics/categories`);
  assert.equal(categories.status, 200);
  const categoriesBody = await categories.json();
  assert.equal(categoriesBody.data.length, DIAGNOSTIC_CATEGORIES.length);

  // Protected routes — 401।
  for (const [path, method] of [
    [`/api/diagnostics/operator/facilities/${fakeId}/services`, "GET"],
    [`/api/diagnostics/operator/facilities/${fakeId}/services`, "POST"],
    [`/api/diagnostics/operator/facilities/${fakeId}/services/${fakeId}`, "PATCH"],
    [`/api/diagnostics/operator/facilities/${fakeId}/bookings`, "GET"],
    [`/api/diagnostics/operator/facilities/${fakeId}/bookings/${fakeId}/status`, "PATCH"],
    ["/api/diagnostics/bookings", "POST"],
    ["/api/diagnostics/bookings/me", "GET"],
    [`/api/diagnostics/bookings/${fakeId}/cancel`, "PATCH"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401, `${method} ${path} must require authentication.`);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});
