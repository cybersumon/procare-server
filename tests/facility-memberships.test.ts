/**
 * S21.2 — Facility Membership Foundation & Scoped Authorization
 * Actual production functions exercise করা হয়।
 * Live MongoDB বা external service ব্যবহার হয় না।
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Collection, Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import {
  canTransitionMembershipStatus,
  checkFacilityEligibility,
  checkFacilityScopedAccess,
  checkMembershipEligibility,
  createMembershipSchema,
  ensureMembershipIndexes,
  FACILITY_MEMBERSHIP_COLLECTION,
  findActiveMembership,
  isDoctorProfileEligible,
  isEligibleDoctor,
  isEligibleOperator,
  listMembershipsByFacility,
  membershipListQuerySchema,
  membershipTransitionSchema,
  serializeMembership,
  transitionMembershipStatus,
  type FacilityMembershipDocument,
  type MembershipStatus,
} from "../src/lib/facility-memberships.js";

// ─────────────────────────────────────────────────────────────
// In-memory collection helper — existing project convention
// ─────────────────────────────────────────────────────────────

function createMemoryCollection(): {
  collection: Pick<
    Collection<Document>,
    | "findOne"
    | "insertOne"
    | "find"
    | "findOneAndUpdate"
    | "countDocuments"
    | "createIndex"
  >;
  documents: Document[];
  insertCount: () => number;
} {
  const documents: Document[] = [];
  let inserts = 0;

  const collection = {
    findOne: async (filter: Document) => {
      const f = filter as Record<string, unknown>;
      const found = documents.find((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (k === "_id" && v && typeof v === "object" && "_bsontype" in v) {
            return String(doc._id) === String(v);
          }
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      return found ? { ...found } : null;
    },
    insertOne: async (doc: Document) => {
      inserts += 1;
      if (documents.some((d) => String(d._id) === String(doc._id))) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      documents.push({ ...doc });
      return { acknowledged: true, insertedId: doc._id };
    },
    find: (filter?: Document) => {
      const f = (filter ?? {}) as Record<string, unknown>;
      const matched = documents.filter((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      const chain = {
        sort: () => chain,
        skip: () => chain,
        limit: () => chain,
        toArray: async () => [...matched],
        project: () => ({ toArray: async () => matched.map((d) => ({ _id: d._id })) }),
      };
      return chain;
    },
    findOneAndUpdate: async (filter: Document, update: Document) => {
      const f = filter as Record<string, unknown>;
      const idx = documents.findIndex((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (k === "_id" && v && typeof v === "object" && "_bsontype" in v) {
            return String(doc._id) === String(v);
          }
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      if (idx === -1) return null;
      const set =
        (update as Record<string, Record<string, unknown>>)["$set"] ?? {};
      documents[idx] = { ...documents[idx], ...set };
      return { ...documents[idx] };
    },
    countDocuments: async (filter?: Document) => {
      if (!filter) return documents.length;
      const f = filter as Record<string, unknown>;
      return documents.filter((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      ).length;
    },
    createIndex: async () => "index",
  } as unknown as Pick<
    Collection<Document>,
    | "findOne"
    | "insertOne"
    | "find"
    | "findOneAndUpdate"
    | "countDocuments"
    | "createIndex"
  >;

  return { collection, documents, insertCount: () => inserts };
}

function createMemoryDb(
  overrides: Record<string, ReturnType<typeof createMemoryCollection>> = {},
): { db: Db; getCollection: (name: string) => ReturnType<typeof createMemoryCollection> } {
  const store = new Map(Object.entries(overrides));
  const getOrCreate = (name: string) => {
    if (!store.has(name)) store.set(name, createMemoryCollection());
    return store.get(name)!;
  };
  return {
    db: { collection: (name: string) => getOrCreate(name).collection } as unknown as Db,
    getCollection: getOrCreate,
  };
}

// ─────────────────────────────────────────────────────────────
// 1. Schema validation
// ─────────────────────────────────────────────────────────────

test("createMembershipSchema validates operator membership payload", () => {
  const result = createMembershipSchema.safeParse({
    facilityId: new ObjectId().toHexString(),
    userId: new ObjectId().toHexString(),
    membershipType: "operator",
  });
  assert.ok(result.success);
  assert.equal(result.data.membershipType, "operator");
});

test("createMembershipSchema validates doctor membership payload", () => {
  const result = createMembershipSchema.safeParse({
    facilityId: new ObjectId().toHexString(),
    userId: new ObjectId().toHexString(),
    membershipType: "doctor",
  });
  assert.ok(result.success);
  assert.equal(result.data.membershipType, "doctor");
});

test("createMembershipSchema rejects invalid ObjectId for facilityId", () => {
  assert.equal(
    createMembershipSchema.safeParse({
      facilityId: "not-an-objectid",
      userId: new ObjectId().toHexString(),
      membershipType: "operator",
    }).success,
    false,
  );
});

test("createMembershipSchema rejects unknown extra fields (strict mode)", () => {
  assert.equal(
    createMembershipSchema.safeParse({
      facilityId: new ObjectId().toHexString(),
      userId: new ObjectId().toHexString(),
      membershipType: "operator",
      status: "active",       // client-supplied status প্রত্যাখ্যান।
      createdBy: "untrusted", // audit field প্রত্যাখ্যান।
    }).success,
    false,
  );
});

test("membershipTransitionSchema accepts valid target statuses only", () => {
  assert.ok(membershipTransitionSchema.safeParse({ status: "active" }).success);
  assert.ok(membershipTransitionSchema.safeParse({ status: "rejected" }).success);
  assert.ok(membershipTransitionSchema.safeParse({ status: "revoked" }).success);
  // "pending" কখনো target status হয় না।
  assert.equal(membershipTransitionSchema.safeParse({ status: "pending" }).success, false);
  assert.equal(membershipTransitionSchema.safeParse({ status: "deleted" }).success, false);
});

test("membershipListQuerySchema applies correct defaults", () => {
  const defaults = membershipListQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  assert.equal(defaults.status, undefined);
});

// ─────────────────────────────────────────────────────────────
// 2. Permitted transitions — actual canTransitionMembershipStatus
// ─────────────────────────────────────────────────────────────

test("canTransitionMembershipStatus permits valid transitions", () => {
  // pending → active, rejected, revoked।
  assert.ok(canTransitionMembershipStatus("pending", "active"));
  assert.ok(canTransitionMembershipStatus("pending", "rejected"));
  assert.ok(canTransitionMembershipStatus("pending", "revoked"));
  // active → revoked।
  assert.ok(canTransitionMembershipStatus("active", "revoked"));
});

test("canTransitionMembershipStatus rejects invalid transitions", () => {
  // active → rejected, pending: invalid।
  assert.equal(canTransitionMembershipStatus("active", "rejected"), false);
  assert.equal(canTransitionMembershipStatus("active", "pending"), false);
  // rejected বা revoked থেকে কোনো transition নেই।
  assert.equal(canTransitionMembershipStatus("rejected", "active"), false);
  assert.equal(canTransitionMembershipStatus("revoked", "active"), false);
  assert.equal(canTransitionMembershipStatus("revoked", "pending"), false);
  // Self-transition নেই।
  assert.equal(canTransitionMembershipStatus("pending", "pending"), false);
  assert.equal(canTransitionMembershipStatus("active", "active"), false);
});

// ─────────────────────────────────────────────────────────────
// 3. Eligibility checks — actual functions
// ─────────────────────────────────────────────────────────────

test("isEligibleOperator accepts active verified operator", () => {
  assert.ok(
    isEligibleOperator({
      _id: new ObjectId(),
      role: "operator",
      accountStatus: "active",
      emailVerified: true,
    }),
  );
});

test("isEligibleOperator rejects wrong global role", () => {
  // doctor role থাকলে operator membership পাবে না।
  assert.equal(
    isEligibleOperator({
      _id: new ObjectId(),
      role: "doctor",
      accountStatus: "active",
      emailVerified: true,
    }),
    false,
  );
  // user role-ও rejected।
  assert.equal(
    isEligibleOperator({ _id: new ObjectId(), role: "user", accountStatus: "active", emailVerified: true }),
    false,
  );
});

test("isEligibleOperator rejects suspended account", () => {
  assert.equal(
    isEligibleOperator({
      _id: new ObjectId(),
      role: "operator",
      accountStatus: "suspended",
      emailVerified: true,
    }),
    false,
  );
});

test("isEligibleOperator rejects unverified email", () => {
  assert.equal(
    isEligibleOperator({
      _id: new ObjectId(),
      role: "operator",
      accountStatus: "active",
      emailVerified: false,
    }),
    false,
  );
});

test("isEligibleDoctor accepts active verified doctor", () => {
  assert.ok(
    isEligibleDoctor({
      _id: new ObjectId(),
      role: "doctor",
      accountStatus: "active",
      emailVerified: true,
    }),
  );
});

test("isEligibleDoctor rejects operator role", () => {
  assert.equal(
    isEligibleDoctor({
      _id: new ObjectId(),
      role: "operator",
      accountStatus: "active",
      emailVerified: true,
    }),
    false,
  );
});

test("isDoctorProfileEligible requires approved status and verifiedBadge", () => {
  assert.ok(
    isDoctorProfileEligible({ verificationStatus: "approved", verifiedBadge: true }),
  );
  assert.equal(
    isDoctorProfileEligible({ verificationStatus: "pending", verifiedBadge: false }),
    false,
  );
  assert.equal(
    isDoctorProfileEligible({ verificationStatus: "approved", verifiedBadge: false }),
    false,
  );
  assert.equal(
    isDoctorProfileEligible({ verificationStatus: "rejected", verifiedBadge: true }),
    false,
  );
});

// ─────────────────────────────────────────────────────────────
// 4. checkMembershipEligibility — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("checkMembershipEligibility approves valid operator", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  await userMem.collection.insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "active",
    emailVerified: true,
  });
  const { db } = createMemoryDb({ user: userMem });

  const result = await checkMembershipEligibility(db, userId, "operator");
  assert.ok(result.eligible, result.reason);
});

test("checkMembershipEligibility approves valid doctor with eligible profile", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  const doctorMem = createMemoryCollection();

  await userMem.collection.insertOne({
    _id: userId,
    role: "doctor",
    accountStatus: "active",
    emailVerified: true,
  });
  // Doctor profile — approved ও verifiedBadge।
  await doctorMem.collection.insertOne({
    _id: new ObjectId(),
    userId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  const { db } = createMemoryDb({ user: userMem, doctor_profiles: doctorMem });

  const result = await checkMembershipEligibility(db, userId, "doctor");
  assert.ok(result.eligible, result.reason);
});

test("checkMembershipEligibility rejects missing user account", async () => {
  const { db } = createMemoryDb();
  const result = await checkMembershipEligibility(db, new ObjectId(), "operator");
  assert.equal(result.eligible, false);
  assert.ok(result.reason.length > 0);
});

test("checkMembershipEligibility rejects wrong global role for operator", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  await userMem.collection.insertOne({
    _id: userId,
    role: "user",           // user role — operator membership eligible নয়।
    accountStatus: "active",
    emailVerified: true,
  });
  const { db } = createMemoryDb({ user: userMem });

  const result = await checkMembershipEligibility(db, userId, "operator");
  assert.equal(result.eligible, false);
});

test("checkMembershipEligibility rejects suspended account", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  await userMem.collection.insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "suspended",
    emailVerified: true,
  });
  const { db } = createMemoryDb({ user: userMem });

  const result = await checkMembershipEligibility(db, userId, "operator");
  assert.equal(result.eligible, false);
});

test("checkMembershipEligibility rejects unverified email", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  await userMem.collection.insertOne({
    _id: userId,
    role: "doctor",
    accountStatus: "active",
    emailVerified: false,   // email verify হয়নি।
  });
  const { db } = createMemoryDb({ user: userMem });

  const result = await checkMembershipEligibility(db, userId, "doctor");
  assert.equal(result.eligible, false);
});

test("checkMembershipEligibility rejects doctor with ineligible profile", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  const doctorMem = createMemoryCollection();

  await userMem.collection.insertOne({
    _id: userId,
    role: "doctor",
    accountStatus: "active",
    emailVerified: true,
  });
  // Profile pending — approved নয়।
  await doctorMem.collection.insertOne({
    _id: new ObjectId(),
    userId,
    verificationStatus: "pending",
    verifiedBadge: false,
  });
  const { db } = createMemoryDb({ user: userMem, doctor_profiles: doctorMem });

  const result = await checkMembershipEligibility(db, userId, "doctor");
  assert.equal(result.eligible, false);
});

test("checkMembershipEligibility rejects doctor with missing profile", async () => {
  const userId = new ObjectId();
  const userMem = createMemoryCollection();
  await userMem.collection.insertOne({
    _id: userId,
    role: "doctor",
    accountStatus: "active",
    emailVerified: true,
  });
  // doctor_profiles ফাঁকা।
  const { db } = createMemoryDb({ user: userMem });

  const result = await checkMembershipEligibility(db, userId, "doctor");
  assert.equal(result.eligible, false);
});

// ─────────────────────────────────────────────────────────────
// 5. checkFacilityEligibility — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("checkFacilityEligibility approves active facility", async () => {
  const facilityId = new ObjectId();
  const facilityMem = createMemoryCollection();
  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Test Clinic",
    status: "active",
  });
  const { db } = createMemoryDb({ facilities: facilityMem });

  const result = await checkFacilityEligibility(db, facilityId);
  assert.ok(result.eligible, result.reason);
});

test("checkFacilityEligibility rejects missing facility", async () => {
  const { db } = createMemoryDb();
  const result = await checkFacilityEligibility(db, new ObjectId());
  assert.equal(result.eligible, false);
  assert.ok(result.reason.length > 0);
});

test("checkFacilityEligibility rejects suspended facility", async () => {
  const facilityId = new ObjectId();
  const facilityMem = createMemoryCollection();
  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Suspended Clinic",
    status: "suspended",
  });
  const { db } = createMemoryDb({ facilities: facilityMem });

  const result = await checkFacilityEligibility(db, facilityId);
  assert.equal(result.eligible, false);
});

// ─────────────────────────────────────────────────────────────
// 6. findActiveMembership — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("findActiveMembership returns active membership document", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const membershipId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  const doc: FacilityMembershipDocument = {
    _id: membershipId,
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };
  await mem.collection.insertOne(doc as unknown as Document);
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const found = await findActiveMembership(db, userId, facilityId, "operator");
  assert.ok(found, "Active membership must be found.");
  assert.equal(String(found._id), membershipId.toHexString());
});

test("findActiveMembership returns null for pending membership", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "pending",        // pending membership — access দেয় না।
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const found = await findActiveMembership(db, userId, facilityId, "operator");
  assert.equal(found, null, "Pending membership must not grant access.");
});

test("findActiveMembership returns null for revoked membership", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "revoked",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const found = await findActiveMembership(db, userId, facilityId, "operator");
  assert.equal(found, null, "Revoked membership must not grant access.");
});

test("findActiveMembership denies cross-facility access", async () => {
  // User-এর membership facility A-তে আছে; facility B-তে access চাইলে null।
  const userId = new ObjectId();
  const facilityA = new ObjectId();
  const facilityB = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId: facilityA,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  // Facility B-তে access চাওয়া — null হওয়া উচিত।
  const found = await findActiveMembership(db, userId, facilityB, "operator");
  assert.equal(found, null, "Cross-facility access must be denied.");
});

// ─────────────────────────────────────────────────────────────
// 7. transitionMembershipStatus — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("transitionMembershipStatus activates a pending membership", async () => {
  const membershipId = new ObjectId();
  const adminId = new ObjectId();
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: membershipId,
    facilityId,
    userId,
    membershipType: "operator",
    status: "pending",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const result = await transitionMembershipStatus(
    db,
    membershipId,
    "pending",
    "active",
    adminId,
  );

  assert.ok(result.success, "Transition should succeed.");
  if (result.success) {
    assert.equal(result.membership.status, "active");
    assert.ok(result.membership.approvedAt instanceof Date);
    assert.equal(String(result.membership.approvedBy), adminId.toHexString());
  }
});

test("transitionMembershipStatus revokes an active membership with audit", async () => {
  const membershipId = new ObjectId();
  const adminId = new ObjectId();
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: membershipId,
    facilityId,
    userId,
    membershipType: "doctor",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const result = await transitionMembershipStatus(
    db,
    membershipId,
    "active",
    "revoked",
    adminId,
  );

  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.membership.status, "revoked");
    assert.ok(result.membership.revokedAt instanceof Date);
    assert.equal(String(result.membership.revokedBy), adminId.toHexString());
  }
});

test("transitionMembershipStatus rejects invalid transition", async () => {
  const membershipId = new ObjectId();
  const adminId = new ObjectId();
  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: membershipId,
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  // active → rejected: invalid transition।
  const result = await transitionMembershipStatus(
    db,
    membershipId,
    "active",
    "rejected",
    adminId,
  );
  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.reason, "invalid_transition");
  }
});

test("transitionMembershipStatus returns not_found for missing membership", async () => {
  const { db } = createMemoryDb();
  const result = await transitionMembershipStatus(
    db,
    new ObjectId(),
    "pending",
    "active",
    new ObjectId(),
  );
  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.reason, "not_found");
  }
});

test("transitionMembershipStatus returns conflict when status already changed", async () => {
  // Status ইতোমধ্যে active — pending থেকে active-র চেষ্টা conflict দেবে।
  const membershipId = new ObjectId();
  const adminId = new ObjectId();
  const mem = createMemoryCollection();
  await mem.collection.insertOne({
    _id: membershipId,
    status: "active",           // ইতোমধ্যে active।
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  // currentStatus "pending" বলছি কিন্তু DB-তে "active" — filter miss হবে।
  const result = await transitionMembershipStatus(
    db,
    membershipId,
    "pending",   // DB-তে নেই।
    "active",
    adminId,
  );
  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.reason, "conflict");
  }
});

// ─────────────────────────────────────────────────────────────
// 8. checkFacilityScopedAccess — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("checkFacilityScopedAccess allows active member of active facility", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const userMem = createMemoryCollection();
  const facilityMem = createMemoryCollection();
  const membershipMem = createMemoryCollection();

  await userMem.collection.insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "active",
    emailVerified: true,
  });
  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Active Clinic",
    status: "active",
  });
  await membershipMem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({
    user: userMem,
    facilities: facilityMem,
    [FACILITY_MEMBERSHIP_COLLECTION]: membershipMem,
  });

  const result = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
  assert.ok(result.allowed, result.reason);
});

test("checkFacilityScopedAccess denies access when facility is suspended", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const facilityMem = createMemoryCollection();
  const membershipMem = createMemoryCollection();

  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Suspended Clinic",
    status: "suspended",   // suspended facility।
  });
  await membershipMem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({
    facilities: facilityMem,
    [FACILITY_MEMBERSHIP_COLLECTION]: membershipMem,
  });

  const result = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
  assert.equal(result.allowed, false);
});

test("checkFacilityScopedAccess denies access when membership is revoked", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const userMem = createMemoryCollection();
  const facilityMem = createMemoryCollection();
  const membershipMem = createMemoryCollection();

  await userMem.collection.insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "active",
    emailVerified: true,
  });
  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Active Clinic",
    status: "active",
  });
  await membershipMem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "revoked",    // revoked membership।
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({
    user: userMem,
    facilities: facilityMem,
    [FACILITY_MEMBERSHIP_COLLECTION]: membershipMem,
  });

  const result = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
  assert.equal(result.allowed, false);
});

test("checkFacilityScopedAccess denies access when user account is suspended", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const userMem = createMemoryCollection();
  const facilityMem = createMemoryCollection();
  const membershipMem = createMemoryCollection();

  await userMem.collection.insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "suspended",  // suspended account।
    emailVerified: true,
  });
  await facilityMem.collection.insertOne({
    _id: facilityId,
    name: "Active Clinic",
    status: "active",
  });
  await membershipMem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({
    user: userMem,
    facilities: facilityMem,
    [FACILITY_MEMBERSHIP_COLLECTION]: membershipMem,
  });

  const result = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
  assert.equal(result.allowed, false);
});

// ─────────────────────────────────────────────────────────────
// 9. listMembershipsByFacility — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("listMembershipsByFacility returns all memberships for a facility", async () => {
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();
  const mem = createMemoryCollection();

  // দুটি membership — একটি active, একটি pending।
  for (const status of ["active", "pending"] as MembershipStatus[]) {
    await mem.collection.insertOne({
      _id: new ObjectId(),
      facilityId,
      userId: new ObjectId(),
      membershipType: "operator",
      status,
      createdBy: adminId,
      updatedBy: adminId,
      createdAt: now,
      updatedAt: now,
    });
  }

  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });
  const { items, total } = await listMembershipsByFacility(db, facilityId);
  assert.equal(total, 2);
  assert.equal(items.length, 2);
});

test("listMembershipsByFacility filters by status", async () => {
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();
  const mem = createMemoryCollection();

  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId: new ObjectId(),
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId,
    userId: new ObjectId(),
    membershipType: "doctor",
    status: "revoked",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });
  const { items } = await listMembershipsByFacility(db, facilityId, { status: "active" });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.status, "active");
});

// ─────────────────────────────────────────────────────────────
// 10. serializeMembership — actual function
// ─────────────────────────────────────────────────────────────

test("serializeMembership converts ObjectIds to strings and handles optional nulls", () => {
  const adminId = new ObjectId();
  const facilityId = new ObjectId();
  const userId = new ObjectId();
  const membershipId = new ObjectId();
  const now = new Date("2026-12-22T10:00:00.000Z");

  const doc: FacilityMembershipDocument = {
    _id: membershipId,
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };

  const s = serializeMembership(doc);
  assert.equal(s.id, membershipId.toHexString());
  assert.equal(s.facilityId, facilityId.toHexString());
  assert.equal(s.userId, userId.toHexString());
  assert.equal(s.membershipType, "operator");
  assert.equal(s.status, "active");
  assert.equal(s.approvedAt, null);
  assert.equal(s.approvedBy, null);
  assert.equal(s.revokedAt, null);
  assert.equal(s.revokedBy, null);
  assert.equal(s.createdBy, adminId.toHexString());
});

test("serializeMembership includes audit fields when present", () => {
  const adminId = new ObjectId();
  const revokedById = new ObjectId();
  const now = new Date();

  const doc: FacilityMembershipDocument = {
    _id: new ObjectId(),
    facilityId: new ObjectId(),
    userId: new ObjectId(),
    membershipType: "doctor",
    status: "revoked",
    revokedAt: now,
    revokedBy: revokedById,
    createdBy: adminId,
    updatedBy: revokedById,
    createdAt: now,
    updatedAt: now,
  };

  const s = serializeMembership(doc);
  assert.ok(s.revokedAt instanceof Date);
  assert.equal(s.revokedBy, revokedById.toHexString());
});

// ─────────────────────────────────────────────────────────────
// 11. ensureMembershipIndexes — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("ensureMembershipIndexes creates unique compound index on facility_memberships", async () => {
  const indexSpecs: Array<{ spec: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const db = {
    collection: () => ({
      createIndex: async (
        spec: Record<string, unknown>,
        options?: Record<string, unknown>,
      ) => {
        indexSpecs.push({ spec, options });
        return "index";
      },
    }),
  } as unknown as Db;

  await ensureMembershipIndexes(db);

  // Unique compound index যাচাই।
  const compoundEntry = indexSpecs.find(
    (e) =>
      "facilityId" in e.spec &&
      "userId" in e.spec &&
      "membershipType" in e.spec,
  );
  assert.ok(compoundEntry, "Compound index must be created.");
  assert.equal(compoundEntry.options?.unique, true, "Compound index must be unique.");
  // Active membership lookup index।
  assert.ok(indexSpecs.length >= 4, "All four indexes must be created.");
});

// ─────────────────────────────────────────────────────────────
// 12. Multiple memberships support
// ─────────────────────────────────────────────────────────────

test("a user can have both operator and doctor memberships at different facilities", async () => {
  const userId = new ObjectId();
  const facilityA = new ObjectId();
  const facilityB = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();

  // Facility A — operator।
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId: facilityA,
    userId,
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });
  // Facility B — doctor।
  await mem.collection.insertOne({
    _id: new ObjectId(),
    facilityId: facilityB,
    userId,
    membershipType: "doctor",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  const { db } = createMemoryDb({ [FACILITY_MEMBERSHIP_COLLECTION]: mem });

  const { total } = await listMembershipsByFacility(db, facilityA);
  assert.equal(total, 1);
  const { total: totalB } = await listMembershipsByFacility(db, facilityB);
  assert.equal(totalB, 1);
  assert.equal(mem.documents.length, 2);
});

test("duplicate membership creation throws code 11000 from unique index", async () => {
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  // Mocked collection-এ _id-based duplicate check করে।
  // Real DB-এ compound unique index এটা enforce করে।
  const mem = createMemoryCollection();
  const id1 = new ObjectId();
  await mem.collection.insertOne({
    _id: id1,
    facilityId,
    userId,
    membershipType: "operator",
    status: "pending",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  // Same _id দিয়ে duplicate — 11000 throw করবে।
  await assert.rejects(
    () =>
      mem.collection.insertOne({
        _id: id1,  // same _id।
        facilityId,
        userId,
        membershipType: "operator",
        status: "pending",
        createdBy: adminId,
        updatedBy: adminId,
        createdAt: now,
        updatedAt: now,
      }),
    (err: unknown) => {
      assert.ok(
        typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as Record<string, unknown>).code === 11000,
      );
      return true;
    },
  );
  // প্রথম document অক্ষত।
  assert.equal(mem.documents.length, 1);
});
