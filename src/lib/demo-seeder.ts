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
import {
  HOMEPAGE_CONFIG_COLLECTION,
  HOMEPAGE_CONFIG_ID,
  HOMEPAGE_LIMITS,
} from "./homepage.js";

export const DEMO_SEED_CONFIRMATION = "I_CONFIRM_PROCARE_DEMO_DATABASE";
export const MAIN_SEED_CONFIRMATION = "I_CONFIRM_PROCARE_MAIN_DATABASE";
export const MAIN_SEED_DATABASE_NAME = "procare_db";

/** Main-database assignment seed-এর meaningful fictional operator ও patient নাম। */
export const MAIN_OPERATOR_NAMES = [
  "Nusrat Ara Begum",
  "Kamrul Hasan",
] as const;

export const MAIN_PATIENT_NAMES = [
  "Md. Rafiul Islam",
  "Jannatul Ferdous",
  "Abdullah Al Mamun",
  "Sharmin Akter",
  "Mehedi Hasan",
  "Tanzila Rahman",
  "Saiful Ahmed",
  "Faria Sultana",
  "Rakib Hossain",
  "Sumaiya Karim",
] as const;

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
  "ProCare Central Hospital",
  "Everwell Medical Centre",
  "Greenleaf Diagnostic & Specialist Centre",
] as const;

/**
 * Fictional demonstration facilities — schema-supported type mapping:
 * "Hospital" → "clinic" (no separate hospital type exists),
 * "Clinic" → "clinic", "Diagnostic centre" → "diagnostic_center"।
 * সব তথ্য কাল্পনিক; বাস্তব প্রতিষ্ঠান নয়।
 */
export const DEMO_FACILITIES = [
  {
    name: "ProCare Central Hospital",
    type: "hospital" as const,
    address: "House 12, Road 7, Dhanmondi, Dhaka 1205 (fictional demo address)",
    city: "Dhaka",
    description:
      "Fictional demonstration multi-specialty hospital in Dhanmondi, Dhaka. Illustrative listing for the ProCare demo dataset; not a real healthcare facility.",
  },
  {
    name: "Everwell Medical Centre",
    type: "clinic" as const,
    address: "House 24, Road 11, Gulshan 1, Dhaka 1212 (fictional demo address)",
    city: "Dhaka",
    description:
      "Fictional demonstration outpatient clinic in Gulshan, Dhaka. Illustrative listing for the ProCare demo dataset; not a real healthcare facility.",
  },
  {
    name: "Greenleaf Diagnostic & Specialist Centre",
    type: "diagnostic_center" as const,
    address: "House 8, Sector 4, Uttara, Dhaka 1230 (fictional demo address)",
    city: "Dhaka",
    description:
      "Fictional demonstration diagnostic and specialist centre in Uttara, Dhaka. Illustrative listing for the ProCare demo dataset; not a real healthcare facility.",
  },
] as const;

const departmentSpecs = [
  { specialty: "Cardiology", conditionKeywords: ["heart", "cardiac"] },
  { specialty: "Dermatology", conditionKeywords: ["skin", "rash"] },
  { specialty: "General Medicine", conditionKeywords: ["general health", "checkup"] },
  { specialty: "Neurology", conditionKeywords: ["brain", "nerves"] },
  { specialty: "Orthopedics", conditionKeywords: ["bone", "joint"] },
  { specialty: "Pediatrics", conditionKeywords: ["child", "children"] },
] as const;

/**
 * Fictional demonstration doctor profiles — index অনুযায়ী departmentSpecs-এর
 * ক্রমেই specialty বসে (Cardiology, Dermatology, General Medicine, Neurology,
 * Orthopedics, Pediatrics, তারপর পুনরাবৃত্তি)। সব তথ্য কাল্পনিক; বাস্তব চিকিৎসক নন।
 */
const demoDoctorProfiles = [
  {
    name: "Dr. Farhana Rahman",
    experienceYears: 15,
    consultationFee: 1500,
    qualifications: "MBBS, FCPS (Cardiology) — fictional demo credential",
    bio: "Fictional demonstration cardiologist focused on preventive heart care, hypertension, and follow-up consultations. Not a real clinician.",
    conditionsTreated: ["Hypertension", "Chest discomfort", "Heart rhythm concerns"],
  },
  {
    name: "Dr. Arif Mahmud",
    experienceYears: 12,
    consultationFee: 1200,
    qualifications: "MBBS, DDV — fictional demo credential",
    bio: "Fictional demonstration dermatologist covering common skin concerns, allergies, and long-term skin care guidance. Not a real clinician.",
    conditionsTreated: ["Acne", "Eczema", "Skin allergies"],
  },
  {
    name: "Dr. Nusrat Jahan",
    experienceYears: 10,
    consultationFee: 800,
    qualifications: "MBBS, FCPS (Medicine) — fictional demo credential",
    bio: "Fictional demonstration general physician supporting routine checkups, fever, and chronic condition follow-ups. Not a real clinician.",
    conditionsTreated: ["Fever", "Diabetes follow-up", "General checkup"],
  },
  {
    name: "Dr. Tanvir Ahmed",
    experienceYears: 18,
    consultationFee: 1800,
    qualifications: "MBBS, MD (Neurology) — fictional demo credential",
    bio: "Fictional demonstration neurologist addressing headache, migraine, and nerve-related concerns. Not a real clinician.",
    conditionsTreated: ["Migraine", "Headache", "Numbness"],
  },
  {
    name: "Dr. Imran Hossain",
    experienceYears: 14,
    consultationFee: 1500,
    qualifications: "MBBS, MS (Orthopedics) — fictional demo credential",
    bio: "Fictional demonstration orthopedic specialist covering joint pain, sports injuries, and posture-related concerns. Not a real clinician.",
    conditionsTreated: ["Joint pain", "Back pain", "Sports injury"],
  },
  {
    name: "Dr. Sadia Karim",
    experienceYears: 11,
    consultationFee: 1000,
    qualifications: "MBBS, FCPS (Pediatrics) — fictional demo credential",
    bio: "Fictional demonstration pediatrician supporting child growth, vaccination schedules, and common childhood illnesses. Not a real clinician.",
    conditionsTreated: ["Child fever", "Growth checkup", "Vaccination guidance"],
  },
  {
    name: "Dr. Mahmud Hasan",
    experienceYears: 20,
    consultationFee: 2000,
    qualifications: "MBBS, MD (Cardiology) — fictional demo credential",
    bio: "Fictional demonstration cardiologist with a focus on cardiac risk assessment and long-term heart health planning. Not a real clinician.",
    conditionsTreated: ["Cardiac risk assessment", "High cholesterol", "Palpitations"],
  },
  {
    name: "Dr. Tasnim Akter",
    experienceYears: 8,
    consultationFee: 1000,
    qualifications: "MBBS, DDV — fictional demo credential",
    bio: "Fictional demonstration dermatologist covering hair fall, pigmentation, and routine skin consultations. Not a real clinician.",
    conditionsTreated: ["Hair fall", "Pigmentation", "Skin rash"],
  },
  {
    name: "Dr. Samiul Islam",
    experienceYears: 9,
    consultationFee: 800,
    qualifications: "MBBS, FCPS (Medicine) — fictional demo credential",
    bio: "Fictional demonstration general physician supporting seasonal illness, fatigue, and preventive health advice. Not a real clinician.",
    conditionsTreated: ["Seasonal illness", "Fatigue", "Preventive checkup"],
  },
  {
    name: "Dr. Nabila Chowdhury",
    experienceYears: 13,
    consultationFee: 1500,
    qualifications: "MBBS, MD (Neurology) — fictional demo credential",
    bio: "Fictional demonstration neurologist covering dizziness, sleep-related concerns, and nerve pain evaluation. Not a real clinician.",
    conditionsTreated: ["Dizziness", "Nerve pain", "Sleep concerns"],
  },
  {
    name: "Dr. Fahim Kabir",
    experienceYears: 16,
    consultationFee: 1600,
    qualifications: "MBBS, MS (Orthopedics) — fictional demo credential",
    bio: "Fictional demonstration orthopedic specialist supporting fracture recovery, knee pain, and mobility concerns. Not a real clinician.",
    conditionsTreated: ["Knee pain", "Fracture recovery", "Mobility concerns"],
  },
  {
    name: "Dr. Samira Haque",
    experienceYears: 12,
    consultationFee: 1200,
    qualifications: "MBBS, FCPS (Pediatrics) — fictional demo credential",
    bio: "Fictional demonstration pediatrician supporting newborn care guidance, feeding questions, and child development checks. Not a real clinician.",
    conditionsTreated: ["Newborn care", "Feeding guidance", "Development checkup"],
  },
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
    homepageConfig: DemoSeedStats;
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

export function buildDemoSeedUsers(
  adminEmail: string,
  passwords: {
    admin: string;
    operator: string;
    patient: string;
    doctor: string;
  },
  options: {
    includeAdmin?: boolean;
    operatorNames?: readonly string[];
    patientNames?: readonly string[];
  } = {},
): DemoSeedUser[] {
  const includeAdmin = options.includeAdmin ?? true;
  const users: DemoSeedUser[] = [];

  if (includeAdmin) {
    users.push({
      key: "s17:user:admin:01",
      id: createDeterministicObjectId("s17:user:admin:01"),
      email: adminEmail.trim().toLowerCase(),
      name: "Demo Admin",
      role: "admin",
      password: passwords.admin,
    });
  }

  for (let index = 1; index <= DEMO_SEED_TARGETS.operators; index += 1) {
    const key = `s17:user:operator:${String(index).padStart(2, "0")}`;
    users.push({
      key,
      id: createDeterministicObjectId(key),
      email: `operator-${String(index).padStart(2, "0")}@demo.procare.test`,
      name: options.operatorNames?.[index - 1] ?? `Demo Operator ${String(index).padStart(2, "0")}`,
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
      name: options.patientNames?.[index - 1] ?? `Demo Patient ${String(index).padStart(2, "0")}`,
      role: "user",
      password: passwords.patient,
    });
  }

  for (let index = 1; index <= DEMO_SEED_TARGETS.doctors; index += 1) {
    const key = `s17:user:doctor:${String(index).padStart(2, "0")}`;
    const profile = demoDoctorProfiles[index - 1];
    users.push({
      key,
      id: createDeterministicObjectId(key),
      email: `doctor-${String(index).padStart(2, "0")}@demo.procare.test`,
      name: profile?.name ?? `Demo Doctor ${String(index).padStart(2, "0")}`,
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
  const profile = demoDoctorProfiles[index];
  return {
    _id: createDeterministicObjectId(key),
    demoSeedKey: key,
    userId,
    name: profile?.name ?? user.name,
    specialty: String(department.specialty),
    clinic: DEMO_CLINICS[index % DEMO_CLINICS.length] ?? DEMO_CLINICS[0],
    city: "Dhaka",
    qualifications: profile?.qualifications ?? "Fictional demo credential.",
    registrationNumber: `DEMO-NOT-VALID-REG-${number}`,
    consultationFee: profile?.consultationFee ?? 500 + (index % 6) * 100,
    credentialDocument: {
      label: "Synthetic demo placeholder",
      reference: "Not a real credential; demo database only.",
    },
    bio: profile?.bio ?? "Fictional demonstration profile; not a real clinician.",
    experienceYears: profile?.experienceYears ?? 0,
    languages: ["Bengali", "English"],
    conditionsTreated: profile ? [...profile.conditionsTreated] : [],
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
  /** Main-database assignment seed-এর জন্য: existing admin preserve করে meaningful নাম ব্যবহার। */
  includeAdmin?: boolean;
  operatorNames?: readonly string[];
  patientNames?: readonly string[];
  /** Existing admin account-এর ObjectId (main DB-তে admin আগে থেকেই থাকতে পারে)। */
  existingAdminId?: ObjectId;
}): Promise<DemoSeedSummary> {
  const now = input.now ?? new Date();
  const includeAdmin = input.includeAdmin ?? true;
  const summary: DemoSeedSummary = {
    mode: input.mode,
    entities: {
      users: createStats(
        (includeAdmin ? DEMO_SEED_TARGETS.admins : 0) +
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
      homepageConfig: createStats(1),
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

  const users = buildDemoSeedUsers(input.adminEmail, input.passwords, {
    includeAdmin,
    operatorNames: input.operatorNames,
    patientNames: input.patientNames,
  });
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
  const adminId = userIds.get("s17:user:admin:01") ?? input.existingAdminId;
  if (!adminId) throw new Error("Demo administrator identity is unavailable.");

  // Demo facility (clinic) — doctor affiliation ও public discovery-র জন্য।
  const facilityCollection = input.db.collection(FACILITY_COLLECTION);
  const facilities: Document[] = [];
  for (let index = 0; index < DEMO_SEED_TARGETS.clinics; index += 1) {
    const number = String(index + 1).padStart(2, "0");
    const key = `s17:facility:${number}`;
    const spec = DEMO_FACILITIES[index] ?? DEMO_FACILITIES[0];
    const name = spec.name;
    const facilityId = createDeterministicObjectId(key);
    const expected: DemoDocument = {
      _id: facilityId,
      demoSeedKey: key,
      name,
      slug: generateSlug(name) || facilityId.toHexString(),
      type: spec.type,
      description: spec.description,
      address: spec.address,
      city: spec.city,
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

  // Homepage configuration singleton — deterministic curated selections।
  // Doctor index round-robin department অনুযায়ী, তাই প্রথম ৬ জন একেকটি specialty-তে।
  const homepageConfigKey = "s17:homepage-config:01";
  const featuredDoctors = doctorProfiles.slice(0, HOMEPAGE_LIMITS.featuredSpecialists);
  const heroDoctors = featuredDoctors.slice(0, 4);
  const featuredFacilities = facilities.slice(0, HOMEPAGE_LIMITS.featuredFacilities);
  // Homepage config-এর _id string ("homepage") — তাই typed collection ব্যবহার করি।
  const homepageCollection = input.db.collection<{ _id: string } & Document>(
    HOMEPAGE_CONFIG_COLLECTION,
  );
  const existingHomepage = await homepageCollection.findOne({ _id: HOMEPAGE_CONFIG_ID });

  if (existingHomepage) {
    if (existingHomepage.demoSeedKey === homepageConfigKey) {
      addResult(summary.entities.homepageConfig, "existing");
    } else {
      // Manually customized বা unrelated configuration কখনো overwrite করি না।
      summary.entities.homepageConfig.unavailable += 1;
    }
  } else if (
    heroDoctors.length < 4 ||
    featuredDoctors.length < HOMEPAGE_LIMITS.featuredSpecialists ||
    featuredFacilities.length < DEMO_SEED_TARGETS.clinics
  ) {
    summary.entities.homepageConfig.unavailable += 1;
  } else if (input.mode === "dry-run") {
    addResult(summary.entities.homepageConfig, "would_create");
  } else {
    // Homepage config-এর _id string ("homepage"), ObjectId নয় — তাই আলাদা shape।
    const homepageDocument: { _id: string } & Document = {
      _id: HOMEPAGE_CONFIG_ID,
      demoSeedKey: homepageConfigKey,
      heroDoctorIds: heroDoctors.map((doctor) => doctor._id),
      featuredSpecialistIds: featuredDoctors.map((doctor) => doctor._id),
      featuredFacilityIds: featuredFacilities.map((facility) => facility._id),
      updatedBy: adminId,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await homepageCollection.insertOne(homepageDocument);
      addResult(summary.entities.homepageConfig, "created");
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const raced = await homepageCollection.findOne({ _id: HOMEPAGE_CONFIG_ID });
      if (raced?.demoSeedKey === homepageConfigKey) {
        addResult(summary.entities.homepageConfig, "existing");
      } else {
        summary.entities.homepageConfig.unavailable += 1;
      }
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
