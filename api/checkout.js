

const { neon } = require('@neondatabase/serverless');
const Stripe = require('stripe');
const crypto = require('crypto');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) throw new Error('Database non configurato');
  return neon(url);
}

function response(res, status, data) {
  return res.status(status).json(data);
}

function validCountryCode(value) {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value);
}

function getShippingZoneName(zone) {
  const names = {
    north: 'Nord Italia',
    center: 'Centro Italia',
    south: 'Sud Italia',
    islands: 'Sicilia e Sardegna'
  };
  return names[zone] || null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return response(res, 405, { error: 'Metodo non consentito' });
  }

  let sql;
  let reservationId = null;
  let reservationCreated = false;

  try {
    sql = getSql();

    const {
      items,
      shippingZone,
      countryCode,
      homeDelivery
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return response(res, 400, { error: 'Carrello vuoto' });
    }

    if (homeDelivery !== undefined && typeof homeDelivery !== 'boolean') {
      return response(res, 400, { error: 'Opzione consegna non valida' });
    }

    const wantsHomeDelivery = homeDelivery === true;
    const deliveryAmount = wantsHomeDelivery ? 500 : 0;

    const selectedCountry = countryCode || 'IT';

    if (!validCountryCode(selectedCountry)) {
      return response(res, 400, { error: 'Paese non valido' });
    }

    let shippingBaseAmount = 0;
    let shippingCountryName = '';
    let shippingLabel = '';
    let finalShippingZone = shippingZone;

    if (selectedCountry === 'IT') {
      const zoneName = getShippingZoneName(shippingZone);

      if (!zoneName) {
        return response(res, 400, { error: 'Seleziona una zona di spedizione valida' });
      }

      const domesticRates = {
        north: 500,
        center: 600,
        south: 700,
        islands: 900
      };

      shippingBaseAmount = domesticRates[shippingZone];
      shippingCountryName = 'Italia';
      shippingLabel = zoneName;
    } else {
      if (shippingZone !== 'international') {
        return response(res, 400, { error: 'Zona internazionale non valida' });
      }

      finalShippingZone = 'international';

      await sql`
        CREATE TABLE IF NOT EXISTS shipping_rates (
          country_code VARCHAR(2) PRIMARY KEY,
          country_name TEXT NOT NULL,
          region TEXT NOT NULL,
          amount_cents INTEGER NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;

      const rates = await sql`
        SELECT country_code, country_name, region, amount_cents
        FROM shipping_rates
        WHERE country_code = ${selectedCountry}
        LIMIT 1
      `;

      if (!rates.length) {
        return response(res, 400, {
          error: 'Non è ancora disponibile una tariffa di spedizione per questo Paese. Contattaci per un preventivo.'
        });
      }

      const rate = rates[0];

      if (
        !rate.country_name ||
        !['europe', 'world'].includes(rate.region) ||
        !Number.isInteger(Number(rate.amount_cents)) ||
        Number(rate.amount_cents) < 0
      ) {
        return response(res, 400, {
          error: 'La tariffa di spedizione per questo Paese non è valida.'
        });
      }

      shippingBaseAmount = Number(rate.amount_cents);
      shippingCountryName = rate.country_name;
      shippingLabel = rate.country_name;
    }

    const totalShippingAmount = shippingBaseAmount + deliveryAmount;

    const normalizedItems = [];

    for (const item of items) {
      const productId = String(item.id || '');
      const quantity = Number(item.quantity);
      const size = String(item.size || 'ONE').toUpperCase();

      if (
        !productId ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 20 ||
        !['S', 'M', 'ONE'].includes(size)
      ) {
        return response(res, 400, { error: 'Prodotto o quantità non validi' });
      }

      normalizedItems.push({
        id: productId,
        quantity,
        size
      });
    }

    const products = await sql`
      SELECT id, name, price
      FROM products
      WHERE id = ANY(${normalizedItems.map(item => item.id)})
    `;

    if (products.length !== new Set(normalizedItems.map(item => item.id)).size) {
      return response(res, 400, { error: 'Uno o più prodotti non sono disponibili' });
    }

    const productMap = new Map(
      products.map(product => [String(product.id), product])
    );

    const stockRows = [];

    for (const item of normalizedItems) {
      const product = productMap.get(item.id);

      if (!product) {
        return response(res, 400, { error: 'Prodotto non trovato' });
      }

      const price = Number(product.price);

      if (!Number.isFinite(price) || price <= 0) {
        return response(res, 400, { error: 'Prezzo prodotto non valido' });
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

    await sql`
      BEGIN
    `;

    try {
      for (const item of stockRows) {
        const updated = await sql`
          UPDATE product_stock
          SET stock = stock - ${item.quantity}
          WHERE product_id = ${item.productId}
            AND size = ${item.size}
            AND stock >= ${item.quantity}
          RETURNING stock
        `;

        if (!updated.length) {
          throw new Error(
            `Disponibilità insufficiente per ${item.productName} (${item.size})`
          );
        }
      }

      await sql`
        INSERT INTO stock_reservations (
          id,
          status,
          items,
          expires_at
        )
        VALUES (
          ${reservationId},
          'reserved',
          ${JSON.stringify(stockRows)},
          NOW() + INTERVAL '30 minutes'
        )
      `;

      await sql`
        COMMIT
      `;

      reservationCreated = true;
    } catch (stockError) {
      await sql`
        ROLLBACK
      `;
      throw stockError;
    }

    const lineItems = stockRows.map(item => ({
      price_data: {
        currency: 'eur',
        product_data: {
          name: `${item.productName} - ${item.size}`
        },
        unit_amount: Math.round(item.price * 100)
      },
      quantity: item.quantity
    }));

    lineItems.push({
      price_data: {
        currency: 'eur',
        product_data: {
          name: wantsHomeDelivery
            ? `Spedizione ${shippingLabel} + consegna a domicilio`
            : `Spedizione ${shippingLabel}`
        },
        unit_amount: totalShippingAmount
      },
      quantity: 1
    });

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,

      shipping_address_collection: {
        allowed_countries: [selectedCountry]
      },

      phone_number_collection: {
        enabled: true
      },

      billing_address_collection: 'auto',
      customer_creation: 'always',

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

      success_url: `${req.headers.origin || 'https://lukolabcustom.vercel.app'}/?checkout=success`,
      cancel_url: `${req.headers.origin || 'https://lukolabcustom.vercel.app'}/?checkout=cancel`
    });

    return response(res, 200, {
      url: session.url
    });

  } catch (error) {
    console.error('Checkout error:', error);

    if (reservationCreated && reservationId && sql) {
      try {
        const reservations = await sql`
          SELECT items, status
          FROM stock_reservations
          WHERE id = ${reservationId}
          LIMIT 1
        `;

        if (reservations.length && reservations[0].status === 'reserved') {
          const reservedItems = reservations[0].items;

          for (const item of reservedItems) {
            await sql`
              UPDATE product_stock
              SET stock = stock + ${item.quantity}
              WHERE product_id = ${item.productId}
                AND size = ${item.size}
            `;
          }

          await sql`
            UPDATE stock_reservations
            SET status = 'released'
            WHERE id = ${reservationId}
              AND status = 'reserved'
          `;
        }
      } catch (rollbackError) {
        console.error('Errore ripristino stock:', rollbackError);
      }
    }

    return response(res, 500, {
      error: error.message || 'Errore durante la creazione del checkout'
    });
  }
};
