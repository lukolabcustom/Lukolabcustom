
const https = require("https");
const crypto = require("crypto");
const { list } = require("@vercel/blob");
const { neon } = require("@neondatabase/serverless");

const CURRENT_PREFIX = "catalog/current-";
const OLD_CATALOG = "catalog/products.json";

const ITALIAN_SHIPPING = {
  north: {
    name: "Spedizione Nord Italia",
    amount: 500
  },
  center: {
    name: "Spedizione Centro Italia",
    amount: 600
  },
  south: {
    name: "Spedizione Sud Italia",
    amount: 700
  },
  islands: {
    name: "Spedizione Sicilia e Sardegna",
    amount: 900
  }
};

const HOME_DELIVERY_AMOUNT = 500;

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

async function readBlob(blob) {
  const separator = blob.url.includes("?") ? "&" : "?";

  const response = await fetch(
    blob.url + separator + "cacheBust=" + Date.now()
  );

  if (!response.ok) {
    throw new Error("Impossibile leggere il catalogo");
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error("Catalogo non valido");
  }

  return data;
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

  const legacy = old.blobs &&
    old.blobs.find(blob => blob.pathname === OLD_CATALOG);

  if (legacy) return readBlob(legacy);

  throw new Error("Catalogo prodotti non disponibile");
}

function stripeRequest(data, idempotencyKey) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(data).toString();

    const request = https.request({
      hostname: "api.stripe.com",
      path: "/v1/checkout/sessions",
      method: "POST",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(
            process.env.STRIPE_SECRET_KEY + ":"
          ).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        "Idempotency-Key": idempotencyKey
      }
    }, response => {
      let result = "";

      response.on("data", chunk => {
        result += chunk;
      });

      response.on("end", () => {
        let json;

        try {
          json = JSON.parse(result);
        } catch {
          return reject(
            new Error("Risposta non valida da Stripe")
          );
        }

        if (response.statusCode >= 400) {
          return reject(
            new Error(json.error?.message || "Errore Stripe")
          );
        }

        resolve(json);
      });
    });

    request.on("error", reject);
    request.write(body);
    request.end();
  });
}

/* PRENOTA LE SCORTE */
async function reserveStock(sql, item) {
  const rows = await sql`
    UPDATE product_stock
    SET quantity = quantity - ${item.quantity}
    WHERE product_id = ${item.id}
      AND size = ${item.size}
      AND quantity >= ${item.quantity}
    RETURNING product_id
  `;

  if (!rows.length) {
    throw new Error(
      `Disponibilità insufficiente per ${item.name}, ${
        item.size === "ONE"
          ? "taglia unica"
          : "taglia " + item.size
      }`
    );
  }
}

/* RIPRISTINA LE SCORTE */
async function restoreStock(sql, reservations) {
  for (const item of [...reservations].reverse()) {
    await sql`
      UPDATE product_stock
      SET quantity = quantity + ${item.quantity}
      WHERE product_id = ${item.id}
        AND size = ${item.size}
    `;
  }
}

/* RILASCIO SICURO DELLA PRENOTAZIONE */
async function releaseReservation(sql, reservationId) {
  const rows = await sql`
    UPDATE stock_reservations
    SET status = 'released'
    WHERE reservation_id = ${reservationId}
      AND status = 'pending'
    RETURNING items
  `;

  if (!rows.length) return;

  let items = rows[0].items || [];

  if (typeof items === "string") {
    items = JSON.parse(items);
  }

  await restoreStock(sql, items);
}

/* VERIFICA LA DESTINAZIONE E CALCOLA LA SPEDIZIONE */
async function getShipping(sql, body) {
  const countryCode = String(
    body.countryCode || ""
  ).trim().toUpperCase();

  const homeDelivery = body.homeDelivery === true;

  if (
    body.homeDelivery !== undefined &&
    typeof body.homeDelivery !== "boolean"
  ) {
    throw new Error("Scelta della consegna non valida");
  }

  let shipping;

  if (countryCode === "IT") {
    const shippingZone = body.shippingZone;
    const option = ITALIAN_SHIPPING[shippingZone];

    if (!option) {
      throw new Error("Seleziona una zona italiana valida");
    }

    shipping = {
      countryCode: "IT",
      countryName: "Italia",
      region: "italy",
      zone: shippingZone,
      name: option.name,
      amount: option.amount
    };

  } else {
    if (!/^[A-Z]{2}$/.test(countryCode)) {
      throw new Error("Seleziona un Paese di destinazione valido");
    }

    const rows = await sql`
      SELECT
        country_code,
        country_name,
        region,
        amount_cents
      FROM shipping_rates
      WHERE country_code = ${countryCode}
      LIMIT 1
    `;

    if (!rows.length) {
      throw new Error(
        "Non è ancora disponibile una tariffa di spedizione per questo Paese. Contattaci per un preventivo."
      );
    }

    const rate = rows[0];
    const amount = Number(rate.amount_cents);

    if (
      !Number.isInteger(amount) ||
      amount < 0 ||
      amount > 100000
    ) {
      throw new Error("Tariffa di spedizione non valida");
    }

    shipping = {
      countryCode: rate.country_code,
      countryName: rate.country_name,
      region: rate.region,
      zone: rate.region,
      name: "Spedizione " + rate.country_name,
      amount
    };
  }

  return {
    ...shipping,
    homeDelivery,
    homeDeliveryAmount: homeDelivery
      ? HOME_DELIVERY_AMOUNT
      : 0,
    totalAmount:
      shipping.amount +
      (homeDelivery ? HOME_DELIVERY_AMOUNT : 0)
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      error: "Metodo non consentito"
    });
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    return res.status(500).json({
      error: "Configurazione Stripe mancante"
    });
  }

  let sql;
  let reservationId;
  let reservationCreated = false;
  let stripeSessionCreated = false;

  const reserved = [];

  try {
    const {
      items,
      shippingZone,
      countryCode,
      homeDelivery
    } = req.body || {};

    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 30
    ) {
      return res.status(400).json({
        error: "Carrello non valido"
      });
    }

    sql = getSql();

    /* CALCOLO SPEDIZIONE DAL DATABASE */
    const shipping = await getShipping(sql, {
      shippingZone,
      countryCode,
      homeDelivery
    });

    const catalog = await getCatalog();

    const quantities = new Map();

    /* CONTROLLA E RAGGRUPPA GLI ARTICOLI */
    for (const item of items) {
      const id = String(item.id || "");
      const requestedSize =
        item.size == null || item.size === ""
          ? null
          : item.size;

      const quantity = Number(item.quantity);

      if (
        !id ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 10 ||
        (
          requestedSize !== null &&
          !["S", "M", "ONE"].includes(requestedSize)
        )
      ) {
        return res.status(400).json({
          error: "Prodotto, taglia o quantità non validi"
        });
      }

      const key = id + "|" + (requestedSize || "");
      const previous = quantities.get(key);

      quantities.set(key, {
        id,
        requestedSize,
        quantity:
          quantity + (previous ? previous.quantity : 0)
      });
    }

    const validated = [];

    /* VERIFICA CATEGORIA E TAGLIA */
    for (const requested of quantities.values()) {
      if (requested.quantity > 10) {
        return res.status(400).json({
          error: "Quantità massima per riga: 10"
        });
      }

      const product = catalog.find(
        p => p.id === requested.id
      );

      if (!product) {
        return res.status(400).json({
          error: "Un prodotto non è più disponibile"
        });
      }

      const isClothing =
        product.category === "Abbigliamento";

      const isHat =
        product.category === "Cappelli";

      if (!isClothing && !isHat) {
        return res.status(400).json({
          error: "Categoria prodotto non valida"
        });
      }

      let size;

      if (isClothing) {
        if (!["S", "M"].includes(requested.requestedSize)) {
          return res.status(400).json({
            error: `Seleziona una taglia valida per ${product.name}`
          });
        }

        size = requested.requestedSize;
      } else {
        if (
          requested.requestedSize !== null &&
          requested.requestedSize !== "ONE"
        ) {
          return res.status(400).json({
            error: `Il cappello ${product.name} è a taglia unica`
          });
        }

        size = "ONE";
      }

      if (
        !Number.isFinite(Number(product.price)) ||
        Number(product.price) <= 0
      ) {
        throw new Error("Prezzo catalogo non valido");
      }

      validated.push({
        id: product.id,
        name: String(product.name),
        price: Number(product.price),
        size,
        quantity: requested.quantity
      });
    }

    /* CREA TABELLA PRENOTAZIONI */
    await sql`
      CREATE TABLE IF NOT EXISTS stock_reservations (
        reservation_id TEXT PRIMARY KEY,
        session_id TEXT,
        items JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    reservationId = crypto.randomUUID();

    /* PRENOTA LE SCORTE */
    for (const item of validated) {
      await reserveStock(sql, item);
      reserved.push(item);
    }

    /* REGISTRA LA PRENOTAZIONE */
    await sql`
      INSERT INTO stock_reservations
        (reservation_id, items, status)
      VALUES
        (
          ${reservationId},
          ${JSON.stringify(reserved)},
          'pending'
        )
    `;

    reservationCreated = true;

    /* PREPARA LE RIGHE PRODOTTO PER STRIPE */
    const params = [];

    validated.forEach((item, index) => {
      const productName =
        item.size === "ONE"
          ? `${item.name} - Taglia unica`
          : `${item.name} - Taglia ${item.size}`;

      params.push(
        [`line_items[${index}][price_data][currency]`, "eur"],
        [
          `line_items[${index}][price_data][product_data][name]`,
          productName
        ],
        [
          `line_items[${index}][price_data][unit_amount]`,
          String(Math.round(item.price * 100))
        ],
        [
          `line_items[${index}][quantity]`,
          String(item.quantity)
        ]
      );
    });

    /* RIGA SPEDIZIONE */
    let shippingIndex = validated.length;

    params.push(
      [`line_items[${shippingIndex}][price_data][currency]`, "eur"],
      [
        `line_items[${shippingIndex}][price_data][product_data][name]`,
        shipping.name
      ],
      [
        `line_items[${shippingIndex}][price_data][unit_amount]`,
        String(shipping.amount)
      ],
      [`line_items[${shippingIndex}][quantity]`, "1"]
    );

    /* SUPPLEMENTO CONSEGNA A DOMICILIO */
    if (shipping.homeDelivery) {
      shippingIndex++;

      params.push(
        [`line_items[${shippingIndex}][price_data][currency]`, "eur"],
        [
          `line_items[${shippingIndex}][price_data][product_data][name]`,
          "Spedizione - Supplemento consegna a domicilio"
        ],
        [
          `line_items[${shippingIndex}][price_data][unit_amount]`,
          String(HOME_DELIVERY_AMOUNT)
        ],
        [`line_items[${shippingIndex}][quantity]`, "1"]
      );
    }

    /* CONFIGURAZIONE CHECKOUT STRIPE */
    params.push(
      ["mode", "payment"],
      ["payment_method_types[0]", "card"],

      [
        "shipping_address_collection[allowed_countries][0]",
        shipping.countryCode
      ],

      ["phone_number_collection[enabled]", "true"],
      ["billing_address_collection", "auto"],
      ["customer_creation", "always"],

      ["metadata[shippingZone]", String(shipping.zone)],
      ["metadata[shippingCountryCode]", shipping.countryCode],
      ["metadata[shippingCountryName]", shipping.countryName],
      ["metadata[shippingRegion]", shipping.region],
      ["metadata[homeDelivery]", shipping.homeDelivery ? "yes" : "no"],
      ["metadata[reservationId]", reservationId],

      [
        "expires_at",
        String(Math.floor(Date.now() / 1000) + 30 * 60)
      ],

      ["success_url", "https://lukolabcustom.vercel.app/?success=1"],
      ["cancel_url", "https://lukolabcustom.vercel.app/?cancel=1"]
    );

    /* CREA SESSIONE STRIPE */
    const session = await stripeRequest(
      params,
      reservationId
    );

    stripeSessionCreated = true;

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

    /*
      Se Stripe ha già creato la sessione,
      non liberiamo automaticamente le scorte.
    */
    if (sql && reservationCreated && !stripeSessionCreated) {
      try {
        await releaseReservation(sql, reservationId);
      } catch (rollbackError) {
        console.error(
          "ERRORE RIPRISTINO SCORTE:",
          rollbackError
        );
      }
    } else if (sql && !reservationCreated && reserved.length) {
      try {
        await restoreStock(sql, reserved);
      } catch (rollbackError) {
        console.error(
          "ERRORE RIPRISTINO SCORTE:",
          rollbackError
        );
      }
    }

    const message = error.message || "";

    if (
      message.includes("Disponibilità insufficiente") ||
      message.includes("taglia") ||
      message.includes("non è più disponibile")
    ) {
      return res.status(409).json({
        error: message
      });
    }

    if (
      message.includes("spedizione") ||
      message.includes("Paese") ||
      message.includes("consegna") ||
      message.includes("zona") ||
      message.includes("tariffa")
    ) {
      return res.status(400).json({
        error: message
      });
    }

    return res.status(500).json({
      error: "Impossibile creare il pagamento. Riprova tra poco."
    });
  }
};
