# Demo database seeding

The demo seeder targets only the dedicated `procare_demo` database. It uses
Better Auth's password hashing and internal adapter; it does not call signup,
send email, create payment results, or contact external providers.

## Configuration

Set the `DEMO_*` values from `.env.example` in the isolated demo environment:

- `DEMO_MONGODB_URI` must point to a dedicated local database or a host whose
  name includes `demo`. Production-looking hosts and `NODE_ENV=production` are
  rejected.
- `DEMO_MONGODB_DB_NAME` must remain `procare_demo`.
- Set the demo Better Auth secret and URL to values used by the isolated demo
  server. Supply the four demo password values and the exact demo Admin email.
- Never copy production credentials or patient information into this database.

## Preview and write

From `procare-server`, preview without database writes:

```text
npm run seed:demo
```

The preview still connects to the configured demo database to detect existing
records. To write, set `DEMO_SEED_CONFIRM=I_CONFIRM_PROCARE_DEMO_DATABASE` and
run:

```text
npm run seed:demo -- --apply
```

The seeder inserts only records bearing its deterministic `demoSeedKey`. It
does not update or delete existing records. Repeated runs reuse matching records
and stop on identity conflicts. Keep the confirmation value unset except for
an intentional isolated-demo seed run.

## Included records and deliberate omissions

The seed targets 1 Admin, 2 Operators, 10 Patients, 12 Doctors, 6 Departments,
3 clinic labels, 60 availability slots, 30 cancelled appointments, and 5
synthetic support tickets. Clinic labels are doctor-profile strings because
the application has no separate clinic collection.

It intentionally creates no payments, reviews, or prescriptions. A payment
cannot be represented as successful without a gateway-verified result;
fabricated reviews would appear to be patient feedback; and prescriptions are
clinical consultation data, not safe generic fixtures. Therefore those
requested quantities remain unseeded rather than being represented falsely.
All generated accounts, profiles, tickets, and appointments are synthetic and
must remain inside the isolated demo database.
