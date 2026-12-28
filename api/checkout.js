


"use strict";

const { neon } = require("@neondatabase/serverless");
const Stripe = require("stripe");
const crypto = require("crypto");

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const EUROPE_RATE = 1500;
const WORLD_RATE = 2800;
const HOME_DELIVERY_RATE = 500;

const EUROPE_CODES = new Set(`
AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR
GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME
MK MT NL NO PL PT RO RS SE SI SJ SK SM UA VA XK
`.trim().split(/\s+/));

const COUNTRY_CODES = new Set(`
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ
OM
PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA
RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ
VA VC VE VG VI VN VU
WF WS
YE YT
ZA ZM ZW
`.trim().split(/\s+/));

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) {
    throw new Error("Database non configurato");
  }

  return neon(url);
}

function response(res, status, data) {
  return res.status(status).json(data);
}

function getShippingZoneName(zone) {
  const names = {
    north: "Nord Italia",
    center: "Centro Italia",
    south: "Sud Italia",
    islands: "Sicilia e Sardegna"
  };

  return names[zone] || null;
}

function getCountryName(code) {
  try {
    return new Intl.DisplayNames(["it"], {
      type: "region"
    }).of(code) || code;
  } catch {
    return code;
  }
}

function getInternationalShipping(code) {
  if (!COUNTRY_CODES.has(code) || code === "IT") {
    return null;
  }

  const isEurope = EUROPE_CODES.has(code);

  return {
    region: isEurope ? "europe" : "world",
    amount: isEurope ? EUROPE_RATE : WORLD_RATE,
    countryName: getCountryName(code)
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return response(res, 405, {
      error: "Metodo non consentito"
    });
  }

  let sql;
  let reservationId = null;
  let reservationCreated = false;

  try {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error("Stripe non configurato");
    }

    sql = getSql();

    const {
      items,
      shippingZone,
      countryCode,
      homeDelivery
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return response(res, 400, {
        error: "Carrello vuoto"
      });
    }

    if (homeDelivery !== undefined && typeof homeDelivery !== "boolean") {
      return response(res, 400, {
        error: "Opzione consegna non valida"
      });
    }

    const wantsHomeDelivery = homeDelivery === true;
    const deliveryAmount = wantsHomeDelivery
      ? HOME_DELIVERY_RATE
      : 0;

    const selectedCountry = String(countryCode || "IT").toUpperCase();

    if (!/^[A-Z]{2}$/.test(selectedCountry)) {
      return response(res, 400, {
        error: "Paese non valido"
      });
    }

    let shippingBaseAmount = 0;
    let shippingCountryName = "";
    let shippingLabel = "";
    let finalShippingZone = shippingZone;

    if (selectedCountry === "IT") {
      const zoneName = getShippingZoneName(shippingZone);

      if (!zoneName) {
        return response(res, 400, {
          error: "Seleziona una zona di spedizione valida"
        });
      }

      const domesticRates = {
        north: 500,
        center: 600,
        south: 700,
        islands: 900
      };

      shippingBaseAmount = domesticRates[shippingZone];
      shippingCountryName = "Italia";
      shippingLabel = zoneName;
    } else {
      if (shippingZone !== "international") {
        return response(res, 400, {
          error: "Zona internazionale non valida"
        });
      }

      const international = getInternationalShipping(selectedCountry);

      if (!international) {
        return response(res, 400, {
          error: "Paese non supportato per la spedizione"
        });
      }

      finalShippingZone = "international";
      shippingBaseAmount = international.amount;
      shippingCountryName = international.countryName;
      shippingLabel = international.countryName;
    }

    const totalShippingAmount =
      shippingBaseAmount + deliveryAmount;

    // Normalizzazione e aggregazione degli articoli duplicati.
    const itemMap = new Map();

    for (const item of items) {
      const productId = String(item.id || "");
      const quantity = Number(item.quantity);
      const size = String(item.size || "ONE").toUpperCase();

      if (
        !productId ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 20 ||
        !["S", "M", "ONE"].includes(size)
      ) {
        return response(res, 400, {
          error: "Prodotto o quantità non validi"
        });
      }

      const key = `${productId}:${size}`;
      const existing = itemMap.get(key);

      if (existing) {
        existing.quantity += quantity;

        if (existing.quantity > 20) {
          return response(res, 400, {
            error: "Quantità massima superata"
          });
        }
      } else {
        itemMap.set(key, {
          id: productId,
          quantity,
          size
        });
      }
    }

    const normalizedItems = Array.from(itemMap.values());
    const productIds = [
      ...new Set(normalizedItems.map(item => item.id))
    ];

    const products = await sql`
      SELECT id, name, price
      FROM products
      WHERE id = ANY(${productIds})
    `;

    if (products.length !== productIds.length) {
      return response(res, 400, {
        error: "Uno o più prodotti non sono disponibili"
      });
    }

    const productMap = new Map(
      products.map(product => [
        String(product.id),
        product
      ])
    );

    const stockRows = [];

    for (const item of normalizedItems) {
      const product = productMap.get(item.id);

      if (!product) {
        return response(res, 400, {
          error: "Prodotto non trovato"
        });
      }

      const price = Number(product.price);

      if (!Number.isFinite(price) || price <= 0) {
        return response(res, 400, {
          error: "Prezzo prodotto non valido"
        });
      }

      stockRows.push({
        productId: item.id,
        productName: product.name,
        price,
        quantity: item.quantity,
        size: item.size
      });
    }

    await sql`
      CREATE TABLE IF NOT EXISTS stock_reservations (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'reserved',
        items JSONB NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      )
    `;

    reservationId = crypto.randomUUID();

    // Prenotazione stock atomica.
    // Se anche una sola taglia non ha disponibilità,
    // l'intera operazione SQL fallisce senza prenotazioni parziali.
    const reservationResult = await sql`
      WITH requested AS (
        SELECT *
        FROM jsonb_to_recordset(
          ${JSON.stringify(stockRows)}::jsonb
        ) AS x(
          "productId" TEXT,
          quantity INTEGER,
          size TEXT
        )
      ),
      updated AS (
        UPDATE product_stock AS ps
        SET stock = ps.stock - requested.quantity
        FROM requested
        WHERE ps.product_id::text = requested."productId"
          AND ps.size = requested.size
          AND ps.stock >= requested.quantity
        RETURNING ps.product_id, ps.size
      ),
      guard AS MATERIALIZED (
        SELECT
          1 / CASE
            WHEN
              (SELECT COUNT(*) FROM updated) =
              (SELECT COUNT(*) FROM requested)
            THEN 1
            ELSE 0
          END AS ok
      ),
      inserted AS (
        INSERT INTO stock_reservations (
          id,
          status,
          items,
          expires_at
        )
        SELECT
          ${reservationId},
          'reserved',
          ${JSON.stringify(stockRows)}::jsonb,
          NOW() + INTERVAL '30 minutes'
        FROM guard
        WHERE guard.ok = 1
        RETURNING id
      )
      SELECT id FROM inserted
    `;

    if (!reservationResult.length) {
      throw new Error("Disponibilità insufficiente per uno o più prodotti");
    }

    reservationCreated = true;

    const lineItems = stockRows.map(item => ({
      price_data: {
        currency: "eur",
        product_data: {
          name: `${item.productName} - ${item.size}`
        },
        unit_amount: Math.round(item.price * 100)
      },
      quantity: item.quantity
    }));

    lineItems.push({
      price_data: {
        currency: "eur",
        product_data: {
          name: wantsHomeDelivery
            ? `Spedizione ${shippingLabel} + consegna a domicilio`
            : `Spedizione ${shippingLabel}`
        },
        unit_amount: totalShippingAmount
      },
      quantity: 1
    });

    const origin = "https://lukolabcustom.vercel.app";

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,

      shipping_address_collection: {
        allowed_countries: [selectedCountry]
      },

      phone_number_collection: {
        enabled: true
      },

      billing_address_collection: "auto",
      customer_creation: "always",

      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,

      metadata: {
        reservationId,
        shippingZone: finalShippingZone,
        shippingCountry: selectedCountry,
        shippingCountryName,
        homeDelivery: String(wantsHomeDelivery),
        shippingAmount: String(totalShippingAmount),
        shippingBaseAmount: String(shippingBaseAmount),
        homeDeliveryAmount: String(deliveryAmount)
      },

      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancel`
    });

    return response(res, 200, {
      url: session.url
    });

  } catch (error) {
    console.error("Checkout error:", error);

    // Se Stripe non crea la sessione, ripristina lo stock.
    if (reservationCreated && reservationId && sql) {
      try {
        await sql`
          WITH reservation AS (
            UPDATE stock_reservations
            SET status = 'released'
            WHERE id = ${reservationId}
              AND status = 'reserved'
            RETURNING items
          ),
          restored AS (
            UPDATE product_stock AS ps
            SET stock = ps.stock + item.quantity
            FROM reservation,
            LATERAL jsonb_to_recordset(reservation.items)
              AS item(
                "productId" TEXT,
                quantity INTEGER,
                size TEXT
              )
            WHERE ps.product_id::text = item."productId"
              AND ps.size = item.size
            RETURNING ps.product_id
          )
          SELECT COUNT(*) FROM restored
        `;
      } catch (rollbackError) {
        console.error(
          "Errore ripristino stock:",
          rollbackError
        );
      }
    }

    return response(res, 500, {
      error: error.message ||
        "Errore durante la creazione del checkout"
    });
  }
};
