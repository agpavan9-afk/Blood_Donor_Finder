import { inTransaction } from "../service/database.mjs";
import { isVerifier, runAuth } from "../service/auth-engine.mjs";
import { createDonor, ensure, lockDonor, recordDonation } from "../service/donors.mjs";
import { createInstitution, validateCoordinates } from "../service/admin.mjs";
import { applyMovement, movementPlan } from "../service/banks.mjs";
import { applicationDate } from "../service/application-date.mjs";

// Coordinates are published site pins where available, otherwise explicitly approximate.
// README records the institutional sources. Donor locations are synthetic neighborhood points.
const institutions = [
  ["stjohns", "hospital", "St. John's Medical College Hospital", "Sarjapur Road, Koramangala, Bengaluru 560034",
    12.929472, 77.618667, "published", "https://www.stjohns.in/", "+918022065003", ""],
  ["manipal", "hospital", "Manipal Hospital - Old Airport Road", "98, HAL Old Airport Road, Kodihalli, Bengaluru 560017",
    12.959, 77.6492, "approximate", "https://www.manipalhospitals.com/oldairportroad/", "18001025555", "info@manipalhospitals.com"],
  ["baptist", "hospital", "Bangalore Baptist Hospital", "Bellary Road, Hebbal, Bengaluru 560024",
    13.03827, 77.58927, "published", "https://bbh.org.in/contact/", "+918022024700", "talk2us@bbh.org.in"],
  ["rotaryttk", "blood-bank", "Rotary Bangalore-TTK Blood Bank", "New Thippasandra Main Road, HAL 3rd Stage, Bengaluru 560075",
    12.972, 77.657, "approximate", "https://www.bmstindia.org/rotary-ttk-blood-bank", "+918025293486", "bloodbank@bmstindia.org", [6, 9, 0, 8, 3, 7, 2, 4]],
  ["redcross", "blood-bank", "Karnataka Red Cross Blood Centre", "26, Red Cross Bhavan, Race Course Road, Bengaluru 560001",
    12.985, 77.581, "approximate", "https://redcrosskarnataka.org/karnataka-red-cross-blood-centre/", "+918022268435", "", [2, 0, 4, 5, 1, 6, 0, 3]],
  ["sankalp", "blood-bank", "Sankalp Blood Centre", "27–28, 7th Cross Road, Vasanth Nagar, Bengaluru",
    12.99182, 77.59198, "published", "https://www.sankalpindia.net/node/5802", "", "", [0, 5, 3, 9, 4, 5, 2, 0]]
];
const donors = [
  ["aditya", "Aditya Rao", "A+", "male", "Jayanagar", 12.929, 77.583, 24, "first"],
  ["ananya", "Ananya Sharma", "A+", "female", "Koramangala", 12.934, 77.623, 28, "eligible"],
  ["rahul", "Rahul Kumar", "B+", "male", "BTM Layout", 12.916, 77.611, 32, "recent"],
  ["sneha", "Sneha Reddy", "B+", "female", "HSR Layout", 12.913, 77.642, 27, "eligible"],
  ["karthik", "Karthik Gowda", "O+", "male", "Banashankari", 12.924, 77.552, 39, "eligible"],
  ["nisha", "Nisha Shetty", "O+", "female", "Indiranagar", 12.979, 77.641, 22, "unavailable"],
  ["arjun", "Arjun Hegde", "AB+", "male", "Malleshwaram", 13.003, 77.568, 49, "first"],
  ["meghana", "Meghana Rao", "AB+", "female", "Rajajinagar", 12.992, 77.554, 31, "restricted"],
  ["vikram", "Vikram Joshi", "A-", "male", "Vijayanagar", 12.974, 77.534, 45, "eligible"],
  ["priya", "Priya Kulkarni", "A-", "female", "JP Nagar", 12.908, 77.585, 20, "unverified"],
  ["akash", "Akash Bhat", "B-", "male", "Whitefield", 12.971, 77.728, 23, "first"],
  ["kavya", "Kavya Murthy", "B-", "female", "Marathahalli", 12.956, 77.701, 34, "recent"],
  ["rohan", "Rohan Naik", "O-", "male", "Hebbal", 13.040, 77.593, 41, "eligible"],
  ["divya", "Divya Pai", "O-", "female", "Yelahanka", 13.100, 77.596, 25, "first"],
  ["nikhil", "Nikhil Desai", "AB-", "male", "Basavanagudi", 12.944, 77.573, 29, "eligible"]
];
const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
const password = (key) => `Bengaluru-${key}-26!`;

export async function seedBengaluru(pool) {
  return inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('blood_donor_finder:seed'), hashtext(current_schema()))");
    const { rows } = await client.query("SELECT demo_key FROM account WHERE demo_key IS NOT NULL");
    const present = new Set(rows.map((row) => row.demo_key));
    let inserted = 0;
    if (!present.has("admin")) {
      const { rows: [existing] } = await client.query("SELECT id, is_demo, role FROM account WHERE lower(username COLLATE \"C\") = 'admin'");
      if (existing && (!existing.is_demo || existing.role !== "admin")) throw new Error("The demo administrator identity is already reserved.");
      if (existing) await client.query("UPDATE account SET demo_key = 'admin' WHERE id = $1", [existing.id]);
      else {
        const hash = await runAuth("hash", ["admin"]);
        if (!isVerifier(hash)) throw new Error("Could not hash the demo administrator credential.");
        await client.query("INSERT INTO account (username, password_hash, role, is_demo, demo_key) VALUES ('admin', $1, 'admin', true, 'admin')", [hash]);
        inserted++;
      }
    }
    const { date: today } = await applicationDate(client, true);
    const { rows: [{ old_date, recent_date }] } = await client.query(`
      SELECT to_char($1::date - 180, 'YYYY-MM-DD') AS old_date,
             to_char($1::date - 20, 'YYYY-MM-DD') AS recent_date
    `, [today]);
    for (const [username, role, institution_name, address, latitude, longitude, precision, website, mobile, email, stock] of institutions) {
      if (present.has(username)) continue;
      await validateCoordinates(latitude, longitude);
      const account = await createInstitution(client, role, { username, institution_name, address, website, mobile, email }, password(username), username);
      await client.query("UPDATE account SET institution_latitude = $1, institution_longitude = $2, location_precision = $3 WHERE id = $4",
        [latitude, longitude, precision, account.id]);
      for (const [i, quantity] of (stock ?? []).entries()) {
        if (!quantity) continue; // Absent rows represent zero, without artificial stock movements.
        const plan = await movementPlan(client, { bank: account.id, actor: account, group: groups[i], quantity,
          direction: "add", kind: "manual", reason: "Opening demonstration stock", date: today, today });
        await applyMovement(client, plan);
      }
      inserted++;
    }
    for (const [index, donor] of donors.entries()) {
      const [username, name, blood_group, gender, locality, latitude, longitude, age, scenario] = donor;
      if (present.has(username)) continue;
      const { rows: [{ birth_date }] } = await client.query(
        "SELECT to_char(make_date(extract(year from $1::date)::integer - $2, 1, 1), 'YYYY-MM-DD') AS birth_date", [today, age]
      );
      const data = { name, blood_group, gender, city: "Bengaluru", birth_date,
        address: `Synthetic profile, ${locality}, Bengaluru`, mobile: `00000000${String(index + 1).padStart(2, "0")}`,
        email: `${username}@example.test` };
      const account = await createDonor(client, username, password(username), data, username);
      const verified = scenario !== "unverified", available = scenario !== "unavailable";
      const reason = scenario === "restricted" ? "Synthetic temporary medical restriction" : "";
      await validateCoordinates(latitude, longitude);
      ensure(await runAuth("donor-restriction", [reason]));
      await client.query(`UPDATE donor SET latitude = $1, longitude = $2, location_precision = 'approximate',
        verified = $3, blood_group_verified = $3::boolean::integer, available = $4, consent_current = 1,
        profile_active = 1, medical_restriction = NULLIF($5, ''), eta_minutes = 20,
        consent_checked_at = extract(epoch from CURRENT_TIMESTAMP)::bigint,
        availability_checked_at = extract(epoch from CURRENT_TIMESTAMP)::bigint,
        eta_checked_at = extract(epoch from CURRENT_TIMESTAMP)::bigint WHERE ref = $6`,
      [latitude, longitude, verified, Number(available), reason, account.donor_ref]);
      await client.query("UPDATE account SET verified = $1 WHERE id = $2", [verified, account.id]);
      if (scenario !== "first" && scenario !== "unverified") {
        const row = await lockDonor(client, account.donor_ref);
        await recordDonation(client, row, old_date, account, "Synthetic demonstration history", today);
        if (scenario === "recent") await recordDonation(client, row, recent_date, account, "Synthetic demonstration history", today);
      }
      inserted++;
    }
    return inserted;
  });
}
