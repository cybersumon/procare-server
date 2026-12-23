import { createHash } from "node:crypto";
import {
  ObjectId,
  type Collection,
  type Db,
  type Document,
} from "mongodb";

import {
  DEPARTMENT_COLLECTION,
  ensureDepartmentIndexes,
} from "./departments.js";
import {
  DOCTOR_COLLECTION,
  ensureDoctorIndexes,
} from "./doctor-verification.js";
import {
  APPOINTMENT_COLLECTION,
  ensureAppointmentIndexes,
} from "./appointments.js";
import {
  ensureScheduleIndexes,
  getTodayDhakaDate,
  dhakaDateTimeToUtc,
  SCHEDULE_COLLECTION,
} from "./slots.js";
import {
  ensureSupportTicketIndexes,
  SUPPORT_TICKET_COLLECTION,
} from "./support-tickets.js";
import {
  ensureFacilityIndexes,
  FACILITY_COLLECTION,
  generateSlug,
} from "./facilities.js";
import {
  ensureMembershipIndexes,
  FACILITY_MEMBERSHIP_COLLECTION,
} from "./facility-memberships.js";

export const DEMO_SEED_CONFIRMATION = "I_CONFIRM_PROCARE_DEMO_DATABASE";

export const DEMO_SEED_TARGETS = {
  admins: 1,
  operators: 2,
  patients: 10,
  doctors: 12,
  departments: 6,
  clinics: 3,
  appointments: 30,
  payments: 20,
  reviews: 15,
  prescriptions: 8,
  supportTickets: 5,
  availabilitySlots: 60,
} as const;

export const DEMO_CLINICS = [
  "ProCare Demo Clinic 1",
  "ProCare Demo Clinic 2",
  "ProCare Demo Clinic 3",
] as const;

const departmentSpecs = [
  { specialty: "Cardiology", conditionKeywords: ["heart", "cardiac"] },
  { specialty: "Dermatology", conditionKeywords: ["skin", "rash"] },
  { specialty: "General Medicine", conditionKeywords: ["general health", "checkup"] },
  { specialty: "Neurology", conditionKeywords: ["brain", "nerves"] },
  { specialty: "Orthopedics", conditionKeywords: ["bone", "joint"] },
  { specialty: "Pediatrics", conditionKeywords: ["child", "children"] },
] as const;

type DemoSeedMode = "dry-run" | "apply";
type DemoWriteResult = "created" | "existing" | "would_create";

export interface DemoAuthAdapter {
  hashPassword(password: string): Promise<string>;
  createUser(user: {
    id: string;
    email: string;
    name: string;
    image: null;
    emailVerified: true;
    role: DemoSeedUser["role"];
    accountStatus: "active";
    tokenVersion: 0;
    demoSeedKey: string;
  }): Promise<{ id: string }>;
  findCredentialAccount(userId: string): Promise<{ password?: string | null } | null>;
  linkCredentialAccount(account: {
    userId: string;
    accountId: string;
    providerId: "credential";
    password: string;
  }): Promise<unknown>;
}

export interface DemoSeedUser {
  key: string;
  id: ObjectId;
  email: string;
  name: string;
  role: "admin" | "operator" | "user" | "doctor";
  password: string;
}

export interface DemoSeedStats {
  target: number;
  created: number;
  existing: number;
  wouldCreate: number;
  availableNow: number;
  unavailable: number;
}

export interface DemoSeedSummary {
  mode: DemoSeedMode;
  entities: {
    users: DemoSeedStats;
    departments: DemoSeedStats;
    facilities: DemoSeedStats;
    doctorAffiliations: DemoSeedStats;
    doctorProfiles: DemoSeedStats;
    availabilitySlots: DemoSeedStats;
    appointments: DemoSeedStats;
    supportTickets: DemoSeedStats;
  };
  clinicLabels: number;
  skippedTargets: {
    payments: { target: number; seeded: 0; reason: string };
    reviews: { target: number; seeded: 0; reason: string };
    prescriptions: { target: number; seeded: 0; reason: string };
  };
}

export function parseDemoSeedMode(args: readonly string[]): DemoSeedMode {
  if (args.length === 0 || (args.length === 1 && args[0] === "--dry-run")) {
    return "dry-run";
  }
  if (args.length === 1 && args[0] === "--apply") return "apply";
  throw new Error("Use no option or --dry-run for preview, or --apply to write.");
}

export function assertDemoSeedWriteConfirmed(
  mode: DemoSeedMode,
  confirmation: string | undefined,
): void {
  if (mode === "apply" && confirmation !== DEMO_SEED_CONFIRMATION) {
    throw new Error("Demo seed write requires the explicit confirmation environment value.");
  }
}

export function createDeterministicObjectId(seedKey: string): ObjectId {
  const hex = createHash("sha256").update(seedKey).digest("hex").slice(0, 24);
  return new ObjectId(hex);
}

export function createDeterministicUuid(seedKey: string): string {
  const bytes = createHash("sha256").update(seedKey).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function buildDemoSeedUsers(adminEmail: string, passwords: {
  admin: string;
  operator: string;
  patient: string;
  doctor: string;
}): DemoSeedUser[] {
  const users: DemoSeedUser[] = [
    {
      key: "s17:user:admin:01",
      id: createDeterministicObjectId("s17:user:admin:01"),
      email: adminEmail.trim().toLowerCase(),
      name: "Demo Admin",
      role: "admin",
      password: passwords.admin,
    },
  ];

  for (let index = 1; index <= DEMO_SEED_TARGETS.operators; index += 1) {
    const key = `s17:user:operator:${String(index).padStart(2, "0")}`;
    users.push({
      key,
      id: createDeterministicObjectId(key),
      email: `operator-${String(index).padStart(2, "0")}@demo.procare.test`,
      name: `Demo Operator ${String(index).padStart(2, "0")}`,
      role: "operator",
      password: passwords.operator,
    });
  }

  for (let index = 1; index <= DEMO_SEED_TARGETS.patients; index += 1) {
    const key = `s17:user:patient:${String(index).padStart(2, "0")}`;
    users.push({
      key,
      id: createDeterministicObjectId(key),
      email: `patient-${String(index).padStart(2, "0")}@demo.procare.test`,
      name: `Demo Patient ${String(index).padStart(2, "0")}`,
      role: "user",
      password: passwords.patient,
    });
  }

  for (let index = 1; index <= DEMO_SEED_TARGETS.doctors; index += 1) {
    const key = `s17:user:doctor:${String(index).padStart(2, "0")}`;
    users.push({
      key,
      id: createDeterministicObjectId(key),
      email: `doctor-${String(index).padStart(2, "0")}@demo.procare.test`,
      name: `Demo Doctor ${String(index).padStart(2, "0")}`,
      role: "doctor",
      password: passwords.doctor,
    });
  }

  return users;
}

interface DemoDocument extends Document {
  _id: ObjectId;
  demoSeedKey: string;
}

export async function insertDemoDocument(
  collection: Pick<Collection<Document>, "findOne" | "insertOne">,
  document: DemoDocument,
  mode: DemoSeedMode,
): Promise<{ result: DemoWriteResult; document: Document }> {
  const existing = await collection.findOne({ _id: document._id });
  if (existing) {
    if (existing.demoSeedKey !== document.demoSeedKey) {
      throw new Error("Demo seed ID conflicts with an unrelated database record.");
    }
    return { result: "existing", document: existing };
  }

  if (mode === "dry-run") {
    return { result: "would_create", document };
  }

  try {
    await collection.insertOne(document);
    return { result: "created", document };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const raced = await collection.findOne({ _id: document._id });
    if (!raced || raced.demoSeedKey !== document.demoSeedKey) throw error;
    return { result: "existing", document: raced };
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

function addResult(stats: DemoSeedStats, result: DemoWriteResult): void {
  if (result === "created") stats.created += 1;
  if (result === "existing") stats.existing += 1;
  if (result === "would_create") stats.wouldCreate += 1;
}

function createStats(target: number): DemoSeedStats {
  return {
    target,
    created: 0,
    existing: 0,
    wouldCreate: 0,
    availableNow: 0,
    unavailable: 0,
  };
}

function assertSeedUserMatches(
  user: Document,
  seed: DemoSeedUser,
): ObjectId {
  if (
    user.demoSeedKey !== seed.key ||
    String(user.email).toLowerCase() !== seed.email ||
    user.role !== seed.role ||
    user.accountStatus !== "active" ||
    user.emailVerified !== true ||
    !(user._id instanceof ObjectId)
  ) {
    throw new Error("Existing demo identity conflicts with the expected seed account.");
  }
  return user._id;
}

async function ensureDemoUser(
  db: Db,
  auth: DemoAuthAdapter | undefined,
  seed: DemoSeedUser,
  mode: DemoSeedMode,
): Promise<{ id: ObjectId; result: DemoWriteResult }> {
  const users = db.collection("user");
  let existing = await users.findOne({ demoSeedKey: seed.key });
  if (!existing) {
    const emailOwner = await users.findOne({ email: seed.email });
    if (emailOwner) {
      throw new Error("A configured demo email is already owned by a non-seed account.");
    }
  } else {
    assertSeedUserMatches(existing, seed);
  }

  let result: DemoWriteResult = existing ? "existing" : "would_create";
  if (!existing && mode === "apply") {
    if (!auth) throw new Error("Better Auth seed adapter is required for writes.");
    try {
      const created = await auth.createUser({
        id: seed.id.toHexString(),
        email: seed.email,
        name: seed.name,
        image: null,
        emailVerified: true,
        role: seed.role,
        accountStatus: "active",
        tokenVersion: 0,
        demoSeedKey: seed.key,
      });
      if (created.id !== seed.id.toHexString()) {
        throw new Error("Better Auth created a demo account with an unexpected ID.");
      }
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const raced = await users.findOne({ demoSeedKey: seed.key });
      if (!raced) throw error;
    }
    existing = await users.findOne({ demoSeedKey: seed.key });
    if (!existing) {
      throw new Error("Better Auth did not persist the expected demo account.");
    }
    assertSeedUserMatches(existing, seed);
    result = "created";
  }

  const userId = existing ? assertSeedUserMatches(existing, seed) : seed.id;
  if (mode === "apply") {
    if (!auth) throw new Error("Better Auth seed adapter is required for writes.");
    const credential = await auth.findCredentialAccount(userId.toHexString());
    if (credential) {
      if (typeof credential.password !== "string" || !credential.password) {
        throw new Error("Existing demo credential is incomplete; it will not be overwritten.");
      }
    } else {
      const passwordHash = await auth.hashPassword(seed.password);
      try {
        await auth.linkCredentialAccount({
          userId: userId.toHexString(),
          accountId: userId.toHexString(),
          providerId: "credential",
          password: passwordHash,
        });
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        const racedCredential = await auth.findCredentialAccount(userId.toHexString());
        if (typeof racedCredential?.password !== "string" || !racedCredential.password) {
          throw error;
        }
      }
    }
  }

  return { id: userId, result };
}

async function ensureDepartments(
  db: Db,
  mode: DemoSeedMode,
  now: Date,
  summary: DemoSeedStats,
): Promise<Document[]> {
  const collection = db.collection(DEPARTMENT_COLLECTION);
  const departments: Document[] = [];
  for (const [index, spec] of departmentSpecs.entries()) {
    const existing = await collection.findOne(
      { specialty: spec.specialty },
      { collation: { locale: "en", strength: 2 } },
    );
    if (existing) {
      if (existing.active === true) {
        departments.push(existing);
        addResult(summary, "existing");
      } else {
        summary.unavailable += 1;
      }
      continue;
    }

    const key = `s17:department:${String(index + 1).padStart(2, "0")}`;
    const document: DemoDocument = {
      _id: createDeterministicObjectId(key),
      demoSeedKey: key,
      specialty: spec.specialty,
      conditionKeywords: [...spec.conditionKeywords],
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await insertDemoDocument(collection, document, mode);
    addResult(summary, inserted.result);
    if (inserted.document.active === true) departments.push(inserted.document);
  }
  return departments;
}

function createDemoDoctorProfile(
  user: DemoSeedUser,
  userId: ObjectId,
  department: Document,
  adminId: ObjectId,
  index: number,
  now: Date,
): DemoDocument {
  const number = String(index + 1).padStart(2, "0");
  const key = `s17:doctor-profile:${number}`;
  return {
    _id: createDeterministicObjectId(key),
    demoSeedKey: key,
    userId,
    name: user.name,
    specialty: String(department.specialty),
    clinic: DEMO_CLINICS[index % DEMO_CLINICS.length] ?? DEMO_CLINICS[0],
    city: "Dhaka",
    qualifications: "Demo-only profile; not a real qualification.",
    registrationNumber: `DEMO-NOT-VALID-REG-${number}`,
    consultationFee: 500 + (index % 6) * 100,
    credentialDocument: {
      label: "Synthetic demo placeholder",
      reference: "Not a real credential; demo database only.",
    },
    bio: "Synthetic demo profile; not a real clinician.",
    experienceYears: 0,
    languages: ["Bengali", "English"],
    conditionsTreated: [],
    verificationStatus: "approved",
    verifiedBadge: true,
    rejectionReason: null,
    reviewedBy: adminId,
    reviewedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function addDaysToLocalDate(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days))
    .toISOString()
    .slice(0, 10);
}

function createDemoSchedule(
  doctor: Document,
  doctorIndex: number,
  dayIndex: number,
  now: Date,
): DemoDocument {
  const day = dayIndex + 1;
  const localDate = addDaysToLocalDate(getTodayDhakaDate(now), day);
  const hour = 9 + (dayIndex % 5);
  const start = `${String(hour).padStart(2, "0")}:00`;
  const end = `${String(hour).padStart(2, "0")}:30`;
  const slotStart = dhakaDateTimeToUtc(localDate, start);
  const slotEnd = dhakaDateTimeToUtc(localDate, end);
  const doctorNumber = String(doctorIndex + 1).padStart(2, "0");
  const dayNumber = String(day).padStart(2, "0");
  const key = `s17:schedule:${doctorNumber}:${dayNumber}`;

  return {
    _id: createDeterministicObjectId(key),
    demoSeedKey: key,
    doctorId: doctor._id,
    doctorName: String(doctor.name),
    clinic: String(doctor.clinic),
    facilityId: doctor.facilityId ?? null,
    localDate,
    slots: [
      {
        slotId: `demo-s17-${doctorNumber}-${dayNumber}`,
        start,
        end,
        startAt: slotStart,
        endAt: slotEnd,
        fee: Number(doctor.consultationFee),
        mode: dayIndex % 2 === 0 ? "online" : "in_person",
        state: "available",
        holdOwner: null,
        expiresAt: null,
        facilityId: doctor.facilityId ?? null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

function createDemoCancelledAppointment(
  schedule: Document,
  slot: Document,
  patientId: ObjectId,
  doctor: Document,
  index: number,
  now: Date,
): DemoDocument {
  const number = String(index + 1).padStart(2, "0");
  const key = `s17:appointment:${number}`;
  return {
    _id: createDeterministicObjectId(key),
    demoSeedKey: key,
    bookingReference: `PRC-DEMO-CANCEL-${number}`,
    patientId,
    doctorId: doctor._id,
    doctorUserId: doctor.userId,
    slotId: String(slot.slotId),
    localDate: String(schedule.localDate),
    start: String(slot.start),
    end: String(slot.end),
    startAt: slot.startAt,
    endAt: slot.endAt,
    doctorName: String(doctor.name),
    cacilityId: doctor.facilityId ?? null,
    flinic: String(doctor.clinic),
    fee: Number(slot.fee),
    mode: slot.mode,
    reason: "Synthetic demo appointment; no patient concern recorded.",
    status: "cancelled",
    attendance: "pending",
    holdExpiresAt: null,
    cancelledAt: now,
    cancellationReason: "Synthetic demo cancellation.",
    createdAt: now,
    updatedAt: now,
  };
}

export function isDemoSlotAvailable(slot: Document, now: Date): boolean {
  return (
    slot.state === "available" &&
    slot.startAt instanceof Date &&
    slot.endAt instanceof Date &&
    slot.startAt > now &&
    slot.endAt > slot.startAt
  );
}

function createDemoSupportTicket(index: number, now: Date): DemoDocument {
  const number = String(index + 1).padStart(2, "0");
  const key = `s17:support-ticket:${number}`;
  return {
    _id: createDeterministicObjectId(key),
    demoSeedKey: key,
    ticketReference: `PRC-SUP-DEMO-${number}`,
    idempotencyKey: createDeterministicUuid(key),
    name: `Demo Contact ${number}`,
    email: `contact-${number}@example.test`,
    subject: "Synthetic demo support request",
    message: "Synthetic demo fixture; this is not a real customer support request.",
    status: "open",
    createdAt: now,
    updatedAt: now,
  };
}

export async function seedDemoDatabase(input: {
  db: Db;
  auth?: DemoAuthAdapter;
  mode: DemoSeedMode;
  adminEmail: string;
  passwords: { admin: string; operator: string; patient: string; doctor: string };
  now?: Date;
}): Promise<DemoSeedSummary> {
  const now = input.now ?? new Date();
  const summary: DemoSeedSummary = {
    mode: input.mode,
    entities: {
      users: createStats(
        DEMO_SEED_TARGETS.admins +
        DEMO_SEED_TARGETS.operators +
        DEMO_SEED_TARGETS.patients +
        DEMO_SEED_TARGETS.doctors,
      ),
      departments: createStats(DEMO_SEED_TARGETS.departments),
      facilities: createStats(DEMO_SEED_TARGETS.clinics),
      doctorAffiliations: createStats(DEMO_SEED_TARGETS.doctors),
      doctorProfiles: createStats(DEMO_SEED_TARGETS.doctors),
      availabilitySlots: createStats(DEMO_SEED_TARGETS.availabilitySlots),
      appointments: createStats(DEMO_SEED_TARGETS.appointments),
      supportTickets: createStats(DEMO_SEED_TARGETS.supportTickets),
    },
    clinicLabels: 0,
    skippedTargets: {
      payments: {
        target: DEMO_SEED_TARGETS.payments,
        seeded: 0,
        reason: "No gateway-verified payment results are fabricated by the seeder.",
      },
      reviews: {
        target: DEMO_SEED_TARGETS.reviews,
        seeded: 0,
        reason: "Synthetic testimonials are not created or presented as patient feedback.",
      },
      prescriptions: {
        target: DEMO_SEED_TARGETS.prescriptions,
        seeded: 0,
        reason: "Clinical prescription records are not fabricated; prescriptions are consultation data.",
      },
    },
  };

  if (input.mode === "apply") {
    if (!input.auth) throw new Error("Better Auth seed adapter is required for writes.");
    await Promise.all([
      ensureDepartmentIndexes(input.db),
      ensureDoctorIndexes(input.db),
      ensureScheduleIndexes(input.db),
      ensureFacilityIndexes(input.db),
      ensureMembershipIndexes(input.db),
      ensureAppointmentIndexes(input.db),
      ensureSupportTicketIndexes(input.db),
    ]);
  }

  const users = buildDemoSeedUsers(input.adminEmail, input.passwords);
  const userIds = new Map<string, ObjectId>();
  const userStats = summary.entities.users;
  for (const seed of users) {
    const result = await ensureDemoUser(input.db, input.auth, seed, input.mode);
    userIds.set(seed.key, result.id);
    addResult(userStats, result.result);
  }

  const departments = await ensureDepartments(
    input.db,
    input.mode,
    now,
    summary.entities.departments,
  );
  const adminId = userIds.get("s17:user:admin:01");
  if (!adminId) throw new Error("Demo administrator identity is unavailable.");

  // Demo facility (clinic) — doctor affiliation ও public discovery-র জন্য।
  const facilityCollection = input.db.collection(FACILITY_COLLECTION);
  const facilities: Document[] = [];
  for (let index = 0; index < DEMO_SEED_TARGETS.clinics; index += 1) {
    const number = String(index + 1).padStart(2, "0");
    const key = `s17:facility:${number}`;
    const name = DEMO_CLINICS[index] ?? DEMO_CLINICS[0];
    const facilityId = createDeterministicObjectId(key);
    const expected: DemoDocument = {
      _id: facilityId,
      demoSeedKey: key,
      name,
      slug: generateSlug(name) || facilityId.toHexString(),
      type: "clinic",
      address: `Demo-only address ${number}, Dhaka`,
      city: "Dhaka",
      departmentIds: departments.map((d) => d._id),
      status: "active",
      createdBy: adminId,
      updatedBy: adminId,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await insertDemoDocument(facilityCollection, expected, input.mode);
    addResult(summary.entities.facilities, inserted.result);
    facilities.push(inserted.document);
  }

  const doctorUsers = users.filter((user) => user.role === "doctor");
  const doctorCollection = input.db.collection(DOCTOR_COLLECTION);
  const doctorProfiles: Document[] = [];
  for (const [index, user] of doctorUsers.entries()) {
    const userId = userIds.get(user.key);
    const department = departments.length > 0
      ? departments[index % departments.length]
      : undefined;
    if (!userId || !department) {
      summary.entities.doctorProfiles.unavailable += 1;
      continue;
    }

    const expected = createDemoDoctorProfile(user, userId, department, adminId, index, now);
    const existingByUser = await doctorCollection.findOne({ userId });
    if (existingByUser && existingByUser.demoSeedKey !== expected.demoSeedKey) {
      throw new Error("Demo doctor account already has an unrelated doctor profile.");
    }
    const profile = await insertDemoDocument(doctorCollection, expected, input.mode);
    addResult(summary.entities.doctorProfiles, profile.result);
    // Doctor profile-এ facilityId রাখি — schedule ও appointment linkage-র জন্য।
    const facility = facilities[index % Math.max(facilities.length, 1)];
    if (facility) {
      profile.document.facilityId = facility._id;
    }
    doctorProfiles.push(profile.document);

    // Doctor-কে একটি demo facility-তে active affiliation দিই।
    if (facility) {
      const affiliationKey = `s17:doctor-affiliation:${String(index + 1).padStart(2, "0")}`;
      const affiliation: DemoDocument = {
        _id: createDeterministicObjectId(affiliationKey),
        demoSeedKey: affiliationKey,
        facilityId: facility._id,
        userId,
        membershipType: "doctor",
        status: "active",
        approvedAt: now,
        approvedBy: adminId,
        createdBy: adminId,
        updatedBy: adminId,
        createdAt: now,
        updatedAt: now,
      };
      const affiliationResult = await insertDemoDocument(
        input.db.collection(FACILITY_MEMBERSHIP_COLLECTION),
        affiliation,
        input.mode,
      );
      addResult(summary.entities.doctorAffiliations, affiliationResult.result);
    } else {
      summary.entities.doctorAffiliations.unavailable += 1;
    }
  }

  const schedules: Document[] = [];
  for (const [doctorIndex, doctor] of doctorProfiles.entries()) {
    for (let dayIndex = 0; dayIndex < 5; dayIndex += 1) {
      const expected = createDemoSchedule(doctor, doctorIndex, dayIndex, now);
      const result = await insertDemoDocument(
        input.db.collection(SCHEDULE_COLLECTION),
        expected,
        input.mode,
      );
      addResult(summary.entities.availabilitySlots, result.result);
      const slots = Array.isArray(result.document.slots) ? result.document.slots : [];
      const hasAvailableSlot = slots.some(
        (slot) => isScheduleSlot(slot) && isDemoSlotAvailable(slot, now),
      );
      if (hasAvailableSlot) {
        summary.entities.availabilitySlots.availableNow += 1;
      } else {
        summary.entities.availabilitySlots.unavailable += 1;
      }
      schedules.push(result.document);
    }
  }
  summary.entities.availabilitySlots.unavailable +=
    DEMO_SEED_TARGETS.availabilitySlots - schedules.length;

  const patients = users.filter((user) => user.role === "user");
  const appointmentCollection = input.db.collection(APPOINTMENT_COLLECTION);
  const appointmentCandidates: Array<{ schedule: Document; slot: Document }> = [];
  for (const schedule of schedules) {
    const slots = Array.isArray(schedule.slots) ? schedule.slots : [];
    for (const candidate of slots) {
      if (isScheduleSlot(candidate)) {
        appointmentCandidates.push({ schedule, slot: candidate });
      }
    }
  }

  for (
    let index = 0;
    index < Math.min(DEMO_SEED_TARGETS.appointments, appointmentCandidates.length);
    index += 1
  ) {
    const candidate = appointmentCandidates[index];
    if (!candidate || !isDemoSlotAvailable(candidate.slot, now)) {
      summary.entities.appointments.unavailable += 1;
      continue;
    }
    const patient = patients[index % Math.max(patients.length, 1)];
    const doctor = doctorProfiles[Math.floor(index / 5)];
    if (!patient || !doctor) {
      summary.entities.appointments.unavailable += 1;
      continue;
    }
    const patientId = userIds.get(patient.key);
    if (!patientId) {
      summary.entities.appointments.unavailable += 1;
      continue;
    }

    const expected = createDemoCancelledAppointment(
      candidate.schedule,
      candidate.slot,
      patientId,
      doctor,
      index,
      now,
    );
    const result = await insertDemoDocument(appointmentCollection, expected, input.mode);
    addResult(summary.entities.appointments, result.result);
  }
  summary.entities.appointments.unavailable +=
    DEMO_SEED_TARGETS.appointments -
    Math.min(DEMO_SEED_TARGETS.appointments, appointmentCandidates.length);

  const tickets = input.db.collection(SUPPORT_TICKET_COLLECTION);
  for (let index = 0; index < DEMO_SEED_TARGETS.supportTickets; index += 1) {
    const result = await insertDemoDocument(
      tickets,
      createDemoSupportTicket(index, now),
      input.mode,
    );
    addResult(summary.entities.supportTickets, result.result);
  }

  summary.clinicLabels = doctorProfiles.length > 0
    ? new Set(doctorProfiles.map((doctor) => doctor.clinic)).size
    : 0;
  return summary;
}

function isScheduleSlot(value: unknown): value is Document {
  return (
    typeof value === "object" &&
    value !== null &&
    "slotId" in value &&
    "startAt" in value &&
    "endAt" in value &&
    "fee" in value
  );
}
