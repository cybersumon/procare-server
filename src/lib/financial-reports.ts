import { ObjectId, type Db, type Document } from "mongodb";

import { APPOINTMENT_COLLECTION } from "./appointments.js";
import { PAYMENT_COLLECTION, PAYMENT_CURRENCY } from "./payments.js";
import { REFUND_COLLECTION } from "./refunds.js";
import { formatMinor, toMinor } from "./money.js";

/** Verified revenue-এর একক সংজ্ঞা — সব report একই নিয়ম ব্যবহার করে। */
export function verifiedPaymentMatch(extra: Document = {}): Document {
  return {
    paymentStatus: "paid",
    currency: PAYMENT_CURRENCY,
    reconciliationRequired: { $ne: true },
    validatedAt: { $type: "date" },
    valId: { $type: "string", $ne: "" },
    amount: { $type: "number", $gt: 0 },
    ...extra,
  };
}

/** Date range filter — validatedAt (Asia/Dhaka দিনের সীমা UTC-তে রূপান্তরিত)। */
export function dhakaDateRangeFilter(from?: string, to?: string): Document | undefined {
  if (!from && !to) return undefined;
  const range: Document = {};
  if (from) range.$gte = new Date(`${from}T00:00:00.000+06:00`);
  if (to) range.$lte = new Date(`${to}T23:59:59.999+06:00`);
  return range;
}

export interface FinancialReportFilters {
  from?: string;
  to?: string;
  facilityId?: ObjectId;
  doctorId?: ObjectId;
}

export interface FinancialReport {
  from: string | null;
  to: string | null;
  currency: string;
  verifiedGrossMinor: number;
  completedRefundMinor: number;
  netRevenueMinor: number;
  commissionMinor: number;
  commissionAvailable: boolean;
  paidCount: number;
  statusBreakdown: Array<{ status: string; count: number; amountMinor: number }>;
  facilityBreakdown: Array<{
    facilityId: string | null;
    grossMinor: number;
    refundMinor: number;
    netMinor: number;
    count: number;
  }>;
  doctorBreakdown: Array<{
    doctorId: string;
    grossMinor: number;
    refundMinor: number;
    netMinor: number;
    count: number;
  }>;
}

/**
 * Database-backed financial report — pagination page নয়, সম্পূর্ণ collection-এর aggregate।
 */
export async function buildFinancialReport(
  db: Db,
  filters: FinancialReportFilters,
): Promise<FinancialReport> {
  const dateRange = dhakaDateRangeFilter(filters.from, filters.to);
  const paymentMatch: Document = verifiedPaymentMatch();
  if (dateRange) paymentMatch.validatedAt = dateRange;
  if (filters.facilityId) paymentMatch.facilityId = filters.facilityId;
  if (filters.doctorId) paymentMatch.doctorId = filters.doctorId;

  const payments = db.collection(PAYMENT_COLLECTION);

  const [grossRows, statusRows, facilityRows, doctorRows, refundRows] = await Promise.all([
    payments
      .aggregate([
        { $match: paymentMatch },
        { $sort: { validatedAt: 1, _id: 1 } },
        { $group: { _id: "$appointmentId", amount: { $first: "$amount" } } },
        {
          $group: {
            _id: null,
            gross: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    payments
      .aggregate([
        {
          $match: {
            ...(dateRange ? { createdAt: dateRange } : {}),
            ...(filters.facilityId ? { facilityId: filters.facilityId } : {}),
            ...(filters.doctorId ? { doctorId: filters.doctorId } : {}),
          },
        },
        {
          $group: {
            _id: "$paymentStatus",
            count: { $sum: 1 },
            amount: { $sum: "$amount" },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray(),
    payments
      .aggregate([
        { $match: paymentMatch },
        { $sort: { validatedAt: 1, _id: 1 } },
        { $group: { _id: "$appointmentId", amount: { $first: "$amount" }, facilityId: { $first: "$facilityId" } } },
        {
          $group: {
            _id: "$facilityId",
            gross: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
        { $sort: { gross: -1 } },
      ])
      .toArray(),
    payments
      .aggregate([
        { $match: paymentMatch },
        { $sort: { validatedAt: 1, _id: 1 } },
        { $group: { _id: "$appointmentId", amount: { $first: "$amount" }, doctorId: { $first: "$doctorId" } } },
        {
          $group: {
            _id: "$doctorId",
            gross: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
        { $sort: { gross: -1 } },
      ])
      .toArray(),
    db
      .collection(REFUND_COLLECTION)
      .aggregate([
        {
          $match: {
            status: "completed",
            ...(dateRange ? { completedAt: dateRange } : {}),
            ...(filters.facilityId ? { facilityId: filters.facilityId } : {}),
            ...(filters.doctorId ? { doctorId: filters.doctorId } : {}),
          },
        },
        {
          $group: {
            _id: null,
            refundMinor: { $sum: "$amountMinor" },
          },
        },
      ])
      .toArray(),
  ]);

  const grossTaka = Number(grossRows[0]?.gross ?? 0);
  const paidCount = Number(grossRows[0]?.count ?? 0);
  const verifiedGrossMinor = toMinor(grossTaka);
  const completedRefundMinor = Number(refundRows[0]?.refundMinor ?? 0);
  const netRevenueMinor = Math.max(0, verifiedGrossMinor - completedRefundMinor);

  // Commission snapshot — payment-এ snapshot থাকলে তার যোগফল; না থাকলে unavailable।
  const commissionRows = await payments
    .aggregate([
      { $match: { ...paymentMatch, "commission.commissionMinor": { $type: "number" } } },
      { $group: { _id: null, commissionMinor: { $sum: "$commission.commissionMinor" } } },
    ])
    .toArray();
  const commissionMinor = Number(commissionRows[0]?.commissionMinor ?? 0);
  const commissionAvailable = commissionRows.length > 0;

  // Facility/doctor breakdown-এ refund বাদ দিই।
  const refundByFacility = await db
    .collection(REFUND_COLLECTION)
    .aggregate([
      {
        $match: {
          status: "completed",
          ...(dateRange ? { completedAt: dateRange } : {}),
        },
      },
      { $group: { _id: "$facilityId", refundMinor: { $sum: "$amountMinor" } } },
    ])
    .toArray();
  const refundFacilityMap = new Map<string, number>();
  for (const row of refundByFacility) {
    refundFacilityMap.set(String(row._id ?? "null"), Number(row.refundMinor ?? 0));
  }

  const refundByDoctor = await db
    .collection(REFUND_COLLECTION)
    .aggregate([
      {
        $match: {
          status: "completed",
          ...(dateRange ? { completedAt: dateRange } : {}),
        },
      },
      { $group: { _id: "$doctorId", refundMinor: { $sum: "$amountMinor" } } },
    ])
    .toArray();
  const refundDoctorMap = new Map<string, number>();
  for (const row of refundByDoctor) {
    refundDoctorMap.set(String(row._id ?? "null"), Number(row.refundMinor ?? 0));
  }

  return {
    from: filters.from ?? null,
    to: filters.to ?? null,
    currency: PAYMENT_CURRENCY,
    verifiedGrossMinor,
    completedRefundMinor,
    netRevenueMinor,
    commissionMinor,
    commissionAvailable,
    paidCount,
    statusBreakdown: statusRows.map((row) => ({
      status: String(row._id ?? "unknown"),
      count: Number(row.count ?? 0),
      amountMinor: toMinor(Number(row.amount ?? 0)),
    })),
    facilityBreakdown: facilityRows.map((row) => {
      const key = String(row._id ?? "null");
      const grossMinor = toMinor(Number(row.gross ?? 0));
      const refundMinor = refundFacilityMap.get(key) ?? 0;
      return {
        facilityId: row._id ? String(row._id) : null,
        grossMinor,
        refundMinor,
        netMinor: Math.max(0, grossMinor - refundMinor),
        count: Number(row.count ?? 0),
      };
    }),
    doctorBreakdown: doctorRows.map((row) => {
      const key = String(row._id ?? "null");
      const grossMinor = toMinor(Number(row.gross ?? 0));
      const refundMinor = refundDoctorMap.get(key) ?? 0;
      return {
        doctorId: key,
        grossMinor,
        refundMinor,
        netMinor: Math.max(0, grossMinor - refundMinor),
        count: Number(row.count ?? 0),
      };
    }),
  };
}

/** Report → CSV rows (formula-safe)। */
export function financialReportToCsvRows(report: FinancialReport): Array<Array<unknown>> {
  const rows: Array<Array<unknown>> = [
    ["ProCare Financial Report"],
    ["From", report.from ?? "all"],
    ["To", report.to ?? "all"],
    ["Currency", report.currency],
    [],
    ["Metric", "Amount"],
    ["Verified gross revenue", formatMinor(report.verifiedGrossMinor)],
    ["Completed refunds", formatMinor(report.completedRefundMinor)],
    ["Net revenue", formatMinor(report.netRevenueMinor)],
    [
      "Platform commission",
      report.commissionAvailable ? formatMinor(report.commissionMinor) : "unavailable",
    ],
    ["Paid transactions", report.paidCount],
    [],
    ["Payment status", "Count", "Amount"],
    ...report.statusBreakdown.map((row) => [row.status, row.count, formatMinor(row.amountMinor)]),
    [],
    ["Facility", "Gross", "Refunds", "Net", "Count"],
    ...report.facilityBreakdown.map((row) => [
      row.facilityId ?? "chamber",
      formatMinor(row.grossMinor),
      formatMinor(row.refundMinor),
      formatMinor(row.netMinor),
      row.count,
    ]),
    [],
    ["Doctor", "Gross", "Refunds", "Net", "Count"],
    ...report.doctorBreakdown.map((row) => [
      row.doctorId,
      formatMinor(row.grossMinor),
      formatMinor(row.refundMinor),
      formatMinor(row.netMinor),
      row.count,
    ]),
  ];
  return rows;
}

/** Doctor-এর নিজের verified transaction list (date range + pagination)। */
export async function listDoctorTransactions(
  db: Db,
  doctorId: ObjectId,
  options: { from?: string; to?: string; page: number; limit: number },
): Promise<{
  items: Array<Record<string, unknown>>;
  total: number;
  grossMinor: number;
  commissionMinor: number;
  commissionAvailable: boolean;
  netMinor: number;
  refundMinor: number;
}> {
  const dateRange = dhakaDateRangeFilter(options.from, options.to);
  const match: Document = verifiedPaymentMatch({ doctorId });
  if (dateRange) match.validatedAt = dateRange;

  const payments = db.collection(PAYMENT_COLLECTION);
  const [items, total, summaryRows, refundRows] = await Promise.all([
    payments
      .find(match)
      .sort({ validatedAt: -1, _id: -1 })
      .skip((options.page - 1) * options.limit)
      .limit(options.limit)
      .toArray(),
    payments.countDocuments(match),
    payments
      .aggregate([
        { $match: match },
        { $sort: { validatedAt: 1, _id: 1 } },
        {
          $group: {
            _id: "$appointmentId",
            amount: { $first: "$amount" },
            commission: { $first: "$commission" },
          },
        },
        {
          $group: {
            _id: null,
            gross: { $sum: "$amount" },
            // snapshot আছে কিনা আলাদা করে গণনা করি — অনুপস্থিত commission কখনো শূন্য ধরা হয় না।
            commission: { $sum: { $ifNull: ["$commission.commissionMinor", 0] } },
            withCommission: {
              $sum: { $cond: [{ $eq: [{ $type: "$commission.commissionMinor" }, "number"] }, 1, 0] },
            },
            totalCount: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    db
      .collection(REFUND_COLLECTION)
      .aggregate([
        {
          $match: {
            doctorId,
            status: "completed",
            ...(dateRange ? { completedAt: dateRange } : {}),
          },
        },
        { $group: { _id: null, refundMinor: { $sum: "$amountMinor" } } },
      ])
      .toArray(),
  ]);

  const grossMinor = toMinor(Number(summaryRows[0]?.gross ?? 0));
  const commissionMinor = Number(summaryRows[0]?.commission ?? 0);
  const withCommission = Number(summaryRows[0]?.withCommission ?? 0);
  const totalCount = Number(summaryRows[0]?.totalCount ?? 0);
  const refundMinor = Number(refundRows[0]?.refundMinor ?? 0);
  // সব transaction-এ snapshot থাকলেই commission সম্পূর্ণ; নাহলে net earnings দেখানো হয় না।
  const commissionAvailable = totalCount > 0 && withCommission === totalCount;

  return {
    items: items.map((doc) => ({
      id: String(doc._id),
      appointmentId: doc.appointmentId ? String(doc.appointmentId) : null,
      bookingReference: doc.bookingReference ?? null,
      tranId: doc.tranId ?? null,
      amount: doc.amount ?? 0,
      currency: doc.currency ?? PAYMENT_CURRENCY,
      paymentStatus: doc.paymentStatus ?? null,
      validatedAt: doc.validatedAt ?? null,
      commission: doc.commission ?? null,
    })),
    total,
    grossMinor,
    commissionMinor,
    commissionAvailable,
    // commission অনুপস্থিত হলে net earnings হিসাব করা হয় না (0 দেখানো misleading)।
    netMinor: commissionAvailable
      ? Math.max(0, grossMinor - commissionMinor - refundMinor)
      : 0,
    refundMinor,
  };
}

/** Facility-এর verified transaction list (operator-scoped)। */
export async function listFacilityTransactions(
  db: Db,
  facilityId: ObjectId,
  options: { from?: string; to?: string; status?: string; page: number; limit: number },
): Promise<{
  items: Array<Record<string, unknown>>;
  total: number;
  grossMinor: number;
  refundMinor: number;
  netMinor: number;
}> {
  const dateRange = dhakaDateRangeFilter(options.from, options.to);
  const baseMatch: Document = { facilityId };
  if (dateRange) baseMatch.createdAt = dateRange;
  if (options.status) baseMatch.paymentStatus = options.status;

  const verifiedMatch: Document = verifiedPaymentMatch({ facilityId });
  if (dateRange) verifiedMatch.validatedAt = dateRange;

  const payments = db.collection(PAYMENT_COLLECTION);
  const [items, total, summaryRows, refundRows] = await Promise.all([
    payments
      .find(baseMatch)
      .sort({ _id: -1 })
      .skip((options.page - 1) * options.limit)
      .limit(options.limit)
      .toArray(),
    payments.countDocuments(baseMatch),
    payments
      .aggregate([
        { $match: verifiedMatch },
        { $sort: { validatedAt: 1, _id: 1 } },
        { $group: { _id: "$appointmentId", amount: { $first: "$amount" } } },
        { $group: { _id: null, gross: { $sum: "$amount" } } },
      ])
      .toArray(),
    db
      .collection(REFUND_COLLECTION)
      .aggregate([
        {
          $match: {
            facilityId,
            status: "completed",
            ...(dateRange ? { completedAt: dateRange } : {}),
          },
        },
        { $group: { _id: null, refundMinor: { $sum: "$amountMinor" } } },
      ])
      .toArray(),
  ]);

  const grossMinor = toMinor(Number(summaryRows[0]?.gross ?? 0));
  const refundMinor = Number(refundRows[0]?.refundMinor ?? 0);

  return {
    items: items.map((doc) => ({
      id: String(doc._id),
      appointmentId: doc.appointmentId ? String(doc.appointmentId) : null,
      bookingReference: doc.bookingReference ?? null,
      tranId: doc.tranId ?? null,
      amount: doc.amount ?? 0,
      currency: doc.currency ?? PAYMENT_CURRENCY,
      paymentStatus: doc.paymentStatus ?? null,
      validatedAt: doc.validatedAt ?? null,
      createdAt: doc.createdAt ?? null,
    })),
    total,
    grossMinor,
    refundMinor,
    netMinor: Math.max(0, grossMinor - refundMinor),
  };
}

/** Appointment lookup helper — reconciliation mismatch detection-এর জন্য। */
export async function findAppointmentForPayment(
  db: Db,
  appointmentId: unknown,
): Promise<Record<string, unknown> | null> {
  if (!(appointmentId instanceof ObjectId)) return null;
  return db
    .collection(APPOINTMENT_COLLECTION)
    .findOne({ _id: appointmentId }, { projection: { fee: 1, status: 1, bookingReference: 1 } });
}
