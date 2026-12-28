
const { neon } = require("@neondatabase/serverless");
const crypto = require("crypto");

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) {
    throw new Error("Connessione Neon non configurata");
  }

  return neon(url);
}

function createToken() {
  if (!process.env.ADMIN_PASSWORD) return null;

  return crypto
    .createHmac("sha256", process.env.ADMIN_PASSWORD)
    .update("luko-lab-admin-session")
    .digest("hex");
}

function isAdmin(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)luko_admin=([^;]+)/);

  if (!match) return false;

  const expected = createToken();

  if (!expected) return false;

  const received = match[1];

  if (
    typeof received !== "string" ||
    received.length !== expected.length
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(received),
    Buffer.from(expected)
  );
}

async function ensureTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS shipping_rates (
      country_code TEXT PRIMARY KEY,
      country_name TEXT NOT NULL,
      region TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT shipping_rates_region_check
        CHECK (region IN ('europe', 'world')),
      CONSTRAINT shipping_rates_amount_check
        CHECK (amount_cents >= 0 AND amount_cents <= 100000)
    )
  `;
}

function cleanCountryCode(value) {
  if (typeof value !== "string") return "";

  return value.trim().toUpperCase();
}

function cleanCountryName(value) {
  if (typeof value !== "string") return "";

  return value.trim().slice(0, 100);
}

function validAmount(value) {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 100000
  );
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const sql = getSql();

    await ensureTable(sql);

    // GET: legge le tariffe.
    // La lettura è pubblica per permettere al checkout
    // di mostrare il prezzo corretto al cliente.
    if (req.method === "GET") {
      const rows = await sql`
        SELECT
          country_code,
          country_name,
          region,
          amount_cents,
          updated_at
        FROM shipping_rates
        ORDER BY country_name ASC
      `;

      return res.status(200).json({
        rates: rows.map(row => ({
          countryCode: row.country_code,
          countryName: row.country_name,
          region: row.region,
          amountCents: Number(row.amount_cents),
          updatedAt: row.updated_at
        }))
      });
    }

    // Da qui in avanti sono consentite solo
    // operazioni riservate all'amministratore.
    if (!isAdmin(req)) {
      return res.status(401).json({
        error: "Non autorizzato"
      });
    }

    // POST: aggiunge o aggiorna una tariffa.
    if (req.method === "POST") {
      const body = req.body || {};

      const countryCode = cleanCountryCode(body.countryCode);
      const countryName = cleanCountryName(body.countryName);
      const region = body.region;
      const amountCents = body.amountCents;

      if (!/^[A-Z]{2}$/.test(countryCode)) {
        return res.status(400).json({
          error: "Codice Paese non valido"
        });
      }

      if (!countryName) {
        return res.status(400).json({
          error: "Nome del Paese obbligatorio"
        });
      }

      if (!["europe", "world"].includes(region)) {
        return res.status(400).json({
          error: "Regione non valida"
        });
      }

      if (!validAmount(amountCents)) {
        return res.status(400).json({
          error: "Prezzo non valido. Usa un importo in centesimi."
        });
      }

      if (countryCode === "IT") {
        return res.status(400).json({
          error: "La tariffa italiana è già gestita dal sito."
        });
      }

      const rows = await sql`
        INSERT INTO shipping_rates (
          country_code,
          country_name,
          region,
          amount_cents,
          updated_at
        )
        VALUES (
          ${countryCode},
          ${countryName},
          ${region},
          ${amountCents},
          NOW()
        )
        ON CONFLICT (country_code)
        DO UPDATE SET
          country_name = EXCLUDED.country_name,
          region = EXCLUDED.region,
          amount_cents = EXCLUDED.amount_cents,
          updated_at = NOW()
        RETURNING
          country_code,
          country_name,
          region,
          amount_cents,
          updated_at
      `;

      const row = rows[0];

      return res.status(200).json({
        ok: true,
        rate: {
          countryCode: row.country_code,
          countryName: row.country_name,
          region: row.region,
          amountCents: Number(row.amount_cents),
          updatedAt: row.updated_at
        }
      });
    }

    // DELETE: elimina una tariffa.
    if (req.method === "DELETE") {
      const countryCode = cleanCountryCode(
        (req.body || {}).countryCode
      );

      if (!/^[A-Z]{2}$/.test(countryCode)) {
        return res.status(400).json({
          error: "Codice Paese non valido"
        });
      }

      const rows = await sql`
        DELETE FROM shipping_rates
        WHERE country_code = ${countryCode}
        RETURNING country_code
      `;

      if (!rows.length) {
        return res.status(404).json({
          error: "Tariffa non trovata"
        });
      }

      return res.status(200).json({
        ok: true,
        message: "Tariffa eliminata"
      });
    }

    res.setHeader("Allow", "GET, POST, DELETE");

    return res.status(405).json({
      error: "Metodo non consentito"
    });

  } catch (error) {
    console.error("SHIPPING RATES ERROR:", error);

    return res.status(500).json({
      error: "Errore durante la gestione delle tariffe"
    });
  }
};
