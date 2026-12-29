


"use strict";

const Stripe = require("stripe");
const { neon } = require("@neondatabase/serverless");
const { list } = require("@vercel/blob");
const crypto = require("crypto");

const CURRENT_PREFIX = "catalog/current-";
const OLD_CATALOG = "catalog/products.json";

const ITALIAN_SHIPPING = {
  north: 500,
  center: 600,
  south: 700,
  islands: 900
};

const EUROPE_RATE = 1500;
const WORLD_RATE = 2800;
const HOME_DELIVERY_RATE = 500;

// Paesi supportati da Stripe Checkout.
// Sono esclusi codici di territori non accettati da Stripe.
const ALLOWED_COUNTRIES = new Set(`
AD AE AF AG AI AL AM AO AQ AR AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CD CF CG CH CI CK CL CM CN CO CR CV CW CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GW GY
HK HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
KE KG KH KI KM KN KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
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

const EUROPE_CODES = new Set(`
AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR
GB GG GI GR HR HU IE IM IS JE LI LT LU LV MC MD ME
MK MT NL NO PL PT RO RS SE SI SJ SM UA VA
`.trim().split(/\s+/));

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) throw new Error("Database non configurato");

  return neon(url);
}

async function readBlob(blob) {
  const response = await fetch(blob.url);

  if (!response.ok) {
    throw new Error("Impossibile leggere il catalogo prodotti");
  }

  const products = await response.json();

  if (!Array.isArray(products)) {
    throw new Error("Catalogo prodotti non valido");
  }

  return products;
}

async function getCatalog() {
  const current = await list({ prefix: CURRENT_PREFIX });

  if (current.blobs && current.blobs.length) {
    const blobs = [...current.blobs].sort((a, b) =>
      a.pathname.localeCompare(b.pathname)
    );

    return readBlob(blobs[blobs.length - 1]);
  }

  const old = await list({ prefix: OLD_CATALOG });

  const legacy = old.blobs?.find(
    blob => blob.pathname === OLD_CATALOG
  );

  if (legacy) return readBlob(legacy);

  throw new Error("Catalogo prodotti non trovato");
}

function normalizeItems(items, products) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Il carrello è vuoto");
  }

  const normalized = [];

  for (const item of items) {
    const product = products.find(p => p.id === item.id);

    if (!product) {
      throw new Error("Un prodotto non è più disponibile");
    }

    const quantity = Number(item.quantity);
    const size = product.category === "Abbigliamento"
      ? item.size
      : "ONE";

    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 10
    ) {
      throw new Error("Quantità prodotto non valida");
    }

    if (
      product.category === "Abbigliamento" &&
      !["S", "M"].includes(size)
    ) {
      throw new Error("Taglia non valida per " + product.name);
    }

    const price = Math.round(Number(product.price) * 100);

    if (!Number.isInteger(price) || price <= 0) {
      throw new Error("Prezzo non valido per " + product.name);
    }

    const existing = normalized.find(
      x => x.productId === product.id && x.size === size
    );

    if (existing) {
      existing.quantity += quantity;

      if (existing.quantity > 10) {
        throw new Error("Quantità massima superata");
      }
    } else {
      normalized.push({
        productId: product.id,
        name: product.name,
        size,
        quantity,
        price
      });
    }
  }

  return normalized;
}

function getShipping(countryCode, shippingZone, homeDelivery) {
  let baseAmount;

  if (countryCode === "IT") {
    baseAmount = ITALIAN_SHIPPING[shippingZone];

    if (!baseAmount) {
      throw new Error("Seleziona una zona italiana valida");
    }
  } else {
    if (!ALLOWED_COUNTRIES.has(countryCode)) {
      throw new Error("Paese di spedizione non supportato");
    }

    baseAmount = EUROPE_CODES.has(countryCode)
      ? EUROPE_RATE
      : WORLD_RATE;
  }

  const homeAmount = homeDelivery
    ? HOME_DELIVERY_RATE
    : 0;

  return {
    baseAmount,
    homeAmount,
    total: baseAmount + homeAmount,
    zone: countryCode === "IT"
      ? shippingZone
      : (EUROPE_CODES.has(countryCode) ? "europe" : "world")
  };
}

async function reserveStock(sql, reservationId, items) {
  const reserved = [];

  try {
    for (const item of items) {
      const rows = await sql`
        UPDATE product_stock
        SET quantity = quantity - ${item.quantity}
        WHERE product_id::text = ${item.productId}
          AND size = ${item.size}
          AND quantity >= ${item.quantity}
        RETURNING product_id
      `;

      if (!rows.length) {
        throw new Error(
          "Disponibilità insufficiente per " +
          item.name + " (" + item.size + ")"
        );
      }

      reserved.push(item);
    }
  } catch (error) {
    for (const item of reserved) {
      await sql`
        UPDATE product_stock
        SET quantity = quantity + ${item.quantity}
        WHERE product_id::text = ${item.productId}
          AND size = ${item.size}
      `;
    }

    await sql`
      UPDATE stock_reservations
      SET status = 'released'
      WHERE reservation_id = ${reservationId}
    `;

    throw error;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metodo non consentito"
    });
  }

  let reservationId = null;
  let sql = null;
  let stockReserved = false;

  try {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error("Stripe non configurato");
    }

    const {
      items,
      shippingZone,
      countryCode,
      homeDelivery
    } = req.body || {};

    const country = String(countryCode || "").toUpperCase();

    if (!country) {
      throw new Error("Seleziona il Paese di destinazione");
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    sql = getSql();

    const products = await getCatalog();
    const cartItems = normalizeItems(items, products);

    const shipping = getShipping(
      country,
      shippingZone,
      homeDelivery === true
    );

    reservationId = crypto.randomUUID();

    const reservationItems = cartItems.map(item => ({
      productId: item.productId,
      size: item.size,
      quantity: item.quantity
    }));

    await sql`
      INSERT INTO stock_reservations (
        reservation_id,
        session_id,
        items,
        status
      )
      VALUES (
        ${reservationId},
        NULL,
        ${JSON.stringify(reservationItems)}::jsonb,
        'reserved'
      )
    `;

    await reserveStock(sql, reservationId, cartItems);
    stockReserved = true;

    const lineItems = cartItems.map(item => ({
      price_data: {
        currency: "eur",
        product_data: {
          name: item.name,
          description: "Taglia " + item.size
        },
        unit_amount: item.price
      },
      quantity: item.quantity
    }));

    lineItems.push({
      price_data: {
        currency: "eur",
        product_data: {
          name: "Spedizione " + country
        },
        unit_amount: shipping.total
      },
      quantity: 1
    });

    const origin = "https://lukolabcustom.vercel.app";

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,

      billing_address_collection: "required",

      shipping_address_collection: {
        allowed_countries: Array.from(ALLOWED_COUNTRIES)
      },

      phone_number_collection: {
        enabled: true
      },

      metadata: {
        reservationId,
        shippingZone: shipping.zone,
        shippingCountry: country,
        shippingCountryName: country,
        homeDelivery: homeDelivery === true ? "true" : "false",
        shippingAmount: String(shipping.total),
        shippingBaseAmount: String(shipping.baseAmount),
        homeDeliveryAmount: String(shipping.homeAmount)
      },

      success_url: origin + "/?checkout=success",
      cancel_url: origin + "/?checkout=cancelled"
    });

    await sql`
      UPDATE stock_reservations
      SET session_id = ${session.id}
      WHERE reservation_id = ${reservationId}
    `;

    return res.status(200).json({
      url: session.url
    });

  } catch (error) {
    console.error("CHECKOUT ERROR:", error);

    if (stockReserved && sql && reservationId) {
      try {
        const rows = await sql`
          UPDATE stock_reservations
          SET status = 'released'
          WHERE reservation_id = ${reservationId}
            AND status = 'reserved'
          RETURNING items
        `;

        if (rows.length) {
          const reservedItems = rows[0].items;

          for (const item of reservedItems) {
            await sql`
              UPDATE product_stock
              SET quantity = quantity + ${item.quantity}
              WHERE product_id::text = ${item.productId}
                AND size = ${item.size}
            `;
          }
        }
      } catch (restoreError) {
        console.error("Errore ripristino scorte:", restoreError);
      }
    }

    if (sql && reservationId && !stockReserved) {
      try {
        await sql`
          UPDATE stock_reservations
          SET status = 'released'
          WHERE reservation_id = ${reservationId}
            AND status = 'reserved'
        `;
      } catch (cleanupError) {
        console.error("Errore chiusura prenotazione:", cleanupError);
      }
    }

    return res.status(400).json({
      error: error.message || "Impossibile avviare il pagamento"
    });
  }
};
