
const Stripe = require('stripe');
const { neon } = require('@neondatabase/serverless');
const { Resend } = require('resend');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) throw new Error('Database non configurato');
  return neon(url);
}

function getHeader(req, name) {
  const key = Object.keys(req.headers || {}).find(
    header => header.toLowerCase() === name.toLowerCase()
  );
  return key ? req.headers[key] : undefined;
}

async function releaseReservation(sql, reservationId) {
  if (!reservationId) return;

  const rows = await sql`
    SELECT items, status
    FROM stock_reservations
    WHERE id = ${reservationId}
    LIMIT 1
  `;

  if (!rows.length || rows[0].status !== 'reserved') return;

  const items = rows[0].items;

  await sql`BEGIN`;

  try {
    for (const item of items) {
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

    await sql`COMMIT`;
  } catch (error) {
    await sql`ROLLBACK`;
    throw error;
  }
}

async function completeReservation(sql, reservationId) {
  if (!reservationId) return false;

  const rows = await sql`
    UPDATE stock_reservations
    SET status = 'completed'
    WHERE id = ${reservationId}
      AND status = 'reserved'
    RETURNING id
  `;

  return rows.length > 0;
}

async function buildOrder(session) {
  const lineItems = await stripe.checkout.sessions.listLineItems(
    session.id,
    { limit: 100 }
  );

  const products = lineItems.data.filter(
    item => !String(item.description || '').startsWith('Spedizione ')
  );

  const shipping = lineItems.data.filter(
    item => String(item.description || '').startsWith('Spedizione ')
  );

  const address = session.shipping_details?.address ||
    session.customer_details?.address ||
    {};

  const metadata = session.metadata || {};

  const shippingCountryName =
    metadata.shippingCountryName ||
    address.country ||
    'Non specificato';

  const homeDelivery = metadata.homeDelivery === 'true';

  const shippingAmount = Number(
    metadata.shippingAmount || 0
  );

  const shippingBaseAmount = Number(
    metadata.shippingBaseAmount || 0
  );

  const homeDeliveryAmount = Number(
    metadata.homeDeliveryAmount || 0
  );

  return {
    session,
    products,
    shipping,
    address,
    shippingCountryName,
    homeDelivery,
    shippingAmount,
    shippingBaseAmount,
    homeDeliveryAmount
  };
}

function euro(amount) {
  return (Number(amount || 0) / 100).toFixed(2).replace('.', ',') + ' €';
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

async function sendOrderEmail(order) {
  const {
    session,
    products,
    address,
    shippingCountryName,
    homeDelivery,
    shippingAmount,
    shippingBaseAmount,
    homeDeliveryAmount
  } = order;

  const customer = session.customer_details || {};
  const customerName = customer.name || 'Cliente';
  const customerEmail = customer.email || 'Non disponibile';
  const phone = customer.phone || 'Non disponibile';

  const productRows = products.map(item => `
    <tr>
      <td style="padding:10px;border-bottom:1px solid #ddd;">
        ${escapeHtml(item.description)}
      </td>
      <td style="padding:10px;border-bottom:1px solid #ddd;text-align:center;">
        ${item.quantity}
      </td>
      <td style="padding:10px;border-bottom:1px solid #ddd;text-align:right;">
        ${euro(item.amount_total)}
      </td>
    </tr>
  `).join('');

  const addressParts = [
    address.line1,
    address.line2,
    address.postal_code,
    address.city,
    address.state,
    address.country
  ].filter(Boolean);

  const fullAddress = addressParts.length
    ? addressParts.map(escapeHtml).join(', ')
    : 'Indirizzo non disponibile';

  const shippingDetails = `
    <p><strong>Paese:</strong> ${escapeHtml(shippingCountryName)}</p>
    <p><strong>Spedizione:</strong> ${euro(shippingBaseAmount)}</p>
    <p><strong>Consegna a domicilio:</strong> ${
      homeDelivery ? 'Sì' : 'No'
    }</p>
    ${
      homeDelivery
        ? `<p><strong>Supplemento domicilio:</strong> ${euro(homeDeliveryAmount)}</p>`
        : ''
    }
    <p><strong>Totale spedizione:</strong> ${euro(shippingAmount)}</p>
  `;

  const html = `
    <div style="font-family:Arial,sans-serif;color:#222;max-width:700px;margin:auto;">
      <h1 style="color:#244b36;">Nuovo ordine Luko Lab Custom</h1>

      <p>È stato completato un pagamento.</p>

      <h2>Cliente</h2>
      <p><strong>Nome:</strong> ${escapeHtml(customerName)}</p>
      <p><strong>Email:</strong> ${escapeHtml(customerEmail)}</p>
      <p><strong>Telefono:</strong> ${escapeHtml(phone)}</p>

      <h2>Indirizzo di spedizione</h2>
      <p>${fullAddress}</p>

      <h2>Prodotti ordinati</h2>
      <table style="width:100%;border-collapse:collapse;">
        <thead>
          <tr>
            <th style="padding:10px;text-align:left;border-bottom:2px solid #244b36;">Prodotto</th>
            <th style="padding:10px;text-align:center;border-bottom:2px solid #244b36;">Quantità</th>
            <th style="padding:10px;text-align:right;border-bottom:2px solid #244b36;">Totale</th>
          </tr>
        </thead>
        <tbody>
          ${productRows || '<tr><td colspan="3">Nessun prodotto trovato</td></tr>'}
        </tbody>
      </table>

      <h2>Spedizione</h2>
      ${shippingDetails}

      <h2>Pagamento</h2>
      <p><strong>Stato:</strong> Pagamento completato</p>
      <p><strong>Totale ordine:</strong> ${euro(session.amount_total)}</p>
      <p><strong>Numero ordine Stripe:</strong> ${escapeHtml(session.id)}</p>

      <hr>
      <p style="color:#777;font-size:12px;">Luko Lab Custom</p>
    </div>
  `;

  const recipient = process.env.ORDER_EMAIL_TO;

  if (!recipient) {
    throw new Error('Variabile ORDER_EMAIL_TO non configurata');
  }

  const result = await resend.emails.send({
    from: process.env.RESEND_FROM_EMAIL,
    to: recipient,
    subject: `Nuovo ordine Luko Lab Custom - ${session.id}`,
    html
  });

  if (result.error) {
    throw new Error(result.error.message || 'Invio email non riuscito');
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Metodo non consentito');
  }

  const signature = getHeader(req, 'stripe-signature');

  if (!signature) {
    return res.status(400).send('Firma Stripe mancante');
  }

  let event;

  try {
    const rawBody = req.body;

    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    console.error('Firma webhook non valida:', error.message);
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  const sql = getSql();

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const reservationId = session.metadata?.reservationId;

        if (session.payment_status !== 'paid') {
          break;
        }

        const completed = await completeReservation(sql, reservationId);

        if (completed) {
          const order = await buildOrder(session);
          await sendOrderEmail(order);
        }

        break;
      }

      case 'checkout.session.expired': {
        const session = event.data.object;
        await releaseReservation(
          sql,
          session.metadata?.reservationId
        );
        break;
      }

      case 'checkout.session.async_payment_failed': {
        const session = event.data.object;
        await releaseReservation(
          sql,
          session.metadata?.reservationId
        );
        break;
      }

      default:
        break;
    }

    return res.status(200).json({ received: true });

  } catch (error) {
    console.error('Errore gestione webhook:', error);
    return res.status(500).json({
      error: 'Errore durante la gestione del webhook'
    });
  }
};
