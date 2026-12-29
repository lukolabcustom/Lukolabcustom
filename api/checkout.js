



const Stripe = require("stripe");
const { neon } = require("@neondatabase/serverless");
const crypto = require("crypto");

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const sql = neon(process.env.DATABASE_URL);

const EUROPE_COUNTRIES = new Set([
  "AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR",
  "HU","IS","IE","IT","LV","LI","LT","LU","MT","NL","NO","PL",
  "PT","RO","SK","SI","ES","SE","CH","GB"
]);

const ALLOWED_COUNTRIES = [
  "AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR",
  "HU","IS","IE","IT","LV","LI","LT","LU","MT","NL","NO","PL",
  "PT","RO","SK","SI","ES","SE","CH","GB","US","CA","AU","NZ",
  "JP","CN","HK","SG","KR","AE","SA","QA","KW","BH","OM","IL",
  "TR","IN","TH","MY","ID","PH","VN","BR","MX","AR","CL","CO",
  "ZA","EG","MA","TN","UA","RS","ME","MK","AL","BA","MD","GE",
  "AM","AZ"
];

const DOMESTIC_RATES = {
  north: 500,
  center: 600,
  south: 700,
  islands: 900
};

function send(res, status, data) {
  return res.status(status).json(data);
}

function normalizeItems(items, products) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Il carrello è vuoto.");
  }

  return items.map((item) => {
    const product = products.find(
      (p) => String(p.id) === String(item.id)
    );

    if (!product) {
      throw new Error("Un prodotto nel carrello non è disponibile.");
    }

    const quantity = Number(item.quantity);
    const size = String(item.size || "ONE").toUpperCase();

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      throw new Error("Quantità prodotto non valida.");
    }

    if (!["ONE", "S", "M"].includes(size)) {
      throw new Error("Taglia non valida.");
    }

    const price = Math.round(Number(product.price) * 100);

    if (!Number.isFinite(price) || price < 1) {
      throw new Error("Prezzo prodotto non valido.");
    }

    return {
      productId: String(product.id),
      name: String(product.name),
      size,
      quantity,
      price
    };
  });
}

function getShipping(countryCode, shippingZone, homeDelivery) {
  const country = String(countryCode || "").toUpperCase();

  if (!ALLOWED_COUNTRIES.includes(country)) {
    throw new Error("Paese di spedizione non supportato.");
  }

  if (country === "IT") {
    const zone = String(shippingZone || "").toLowerCase();
    const base = DOMESTIC_RATES[zone];

    if (!base) {
      throw new Error("Seleziona la zona di spedizione.");
    }

    return {
      amount: base + (homeDelivery === true ? 500 : 0),
      description:
        "Spedizione Italia" +
        (homeDelivery === true ? " - consegna a domicilio" : "")
    };
  }

  if (EUROPE_COUNTRIES.has(country)) {
    return {
      amount: 1500,
      description: "Spedizione Europa"
    };
  }

  return {
    amount: 2800,
    description: "Spedizione resto del mondo"
  };
}

async function getProducts() {
  return await sql`
    SELECT id, name, price, category
    FROM products
  `;
}

async function reserveStock(reservationId, items) {
  await sql`
    INSERT INTO stock_reservations
      (reservation_id, session_id, items, status)
    VALUES
      (${reservationId}, '', ${JSON.stringify(items)}::jsonb, 'reserved')
  `;

  const reserved = [];

  try {
    for (const item of items) {
      const result = await sql`
        UPDATE product_stock
        SET quantity = quantity - ${item.quantity}
        WHERE product_id::text = ${item.productId}
          AND size = ${item.size}
          AND quantity >= ${item.quantity}
        RETURNING product_id
      `;

      if (result.length === 0) {
        throw new Error(
          `Disponibilità insufficiente per ${item.name} (${item.size}).`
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

async function releaseStock(reservationId, items) {
  for (const item of items) {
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
      AND status = 'reserved'
  `;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return send(res, 405, { error: "Metodo non consentito." });
  }

  let reservationId = null;
  let normalizedItems = [];
  let stockReserved = false;
  let session = null;

  try {
    const {
      items,
      shippingZone,
      countryCode,
      homeDelivery
    } = req.body || {};

    const products = await getProducts();

    normalizedItems = normalizeItems(items, products);

    const shipping = getShipping(
      countryCode,
      shippingZone,
      homeDelivery
    );

    reservationId = crypto.randomUUID();

    await reserveStock(reservationId, normalizedItems);
    stockReserved = true;

    const lineItems = normalizedItems.map((item) => ({
      quantity: item.quantity,
      price_data: {
        currency: "eur",
        unit_amount: item.price,
        product_data: {
          name: item.name,
          description: "Taglia: " + item.size
        }
      }
    }));

    lineItems.push({
      quantity: 1,
      price_data: {
        currency: "eur",
        unit_amount: shipping.amount,
        product_data: {
          name: shipping.description
        }
      }
    });

    session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: lineItems,

      shipping_address_collection: {
        allowed_countries: ALLOWED_COUNTRIES
      },

      billing_address_collection: "required",
      phone_number_collection: {
        enabled: true
      },

      metadata: {
        reservationId,
        shippingZone: String(shippingZone || ""),
        countryCode: String(countryCode || "").toUpperCase(),
        homeDelivery: homeDelivery === true ? "true" : "false"
      },

      success_url:
        "https://lukolabcustom.vercel.app/?success=true",
      cancel_url:
        "https://lukolabcustom.vercel.app/?cancelled=true"
    });

    await sql`
      UPDATE stock_reservations
      SET session_id = ${session.id}
      WHERE reservation_id = ${reservationId}
    `;

    return send(res, 200, { url: session.url });

  } catch (error) {
    console.error("CHECKOUT ERROR:", error);

    if (session && session.id) {
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch (expireError) {
        console.error("SESSION EXPIRY ERROR:", expireError);
      }
    }

    if (stockReserved && reservationId) {
      try {
        await releaseStock(reservationId, normalizedItems);
      } catch (releaseError) {
        console.error("STOCK RELEASE ERROR:", releaseError);
      }
    }

    if (reservationId && !stockReserved) {
      try {
        await sql`
          UPDATE stock_reservations
          SET status = 'released'
          WHERE reservation_id = ${reservationId}
            AND status = 'reserved'
        `;
      } catch (dbError) {
        console.error("RESERVATION UPDATE ERROR:", dbError);
      }
    }

    return send(res, 500, {
      error: error.message || "Errore durante la creazione del pagamento."
    });
  }
};
