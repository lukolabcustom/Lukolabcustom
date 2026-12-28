
"use strict";

const Stripe = require("stripe");
const { neon } = require("@neondatabase/serverless");
const { Resend } = require("resend");

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) throw new Error("Database non configurato");
  return neon(url);
}

function getHeader(req, name) {
  const key = Object.keys(req.headers || {}).find(
    header => header.toLowerCase() === name.toLowerCase()
  );

  return key ? req.headers[key] : undefined;
}

function euro(amount) {
  return (
    (Number(amount || 0) / 100).toFixed(2).replace(".", ",") + " €"
  );
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

/*
 * Aggiunge i campi per la gestione delle email.
 * Le colonne esistenti non vengono cancellate.
 */
async function prepareReservationTable(sql) {
  await sql`
    ALTER TABLE stock_reservations
    ADD COLUMN IF NOT EXISTS email_status TEXT NOT NULL DEFAULT 'pending'
  `;

  await sql`
    ALTER TABLE stock_reservations
    ADD COLUMN IF NOT EXISTS email_attempt_at TIMESTAMPTZ
  `;

  await sql`
    ALTER TABLE stock_reservations
    ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMPTZ
  `;

  await sql`
    ALTER TABLE stock_reservations
    ADD COLUMN IF NOT EXISTS email_error TEXT
  `;
}

/*
 * Rilascia lo stock con un'unica operazione atomica.
 * Soltanto il primo webhook che trova la prenotazione
 * nello stato "reserved" può restituire le quantità.
 */
async function releaseReservation(sql, reservationId) {
  if (!reservationId) return false;

  const rows = await sql`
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
    SELECT COUNT(*)::int AS restored_count
    FROM restored
  `;

  return Number(rows[0]?.restored_count || 0) > 0;
}

/*
 * Segna la prenotazione come completata.
 * Se è già completata, non la modifica.
 */
async function completeReservation(sql, reservationId) {
  if (!reservationId) {
    throw new Error("ID prenotazione mancante");
  }

  await sql`
    UPDATE stock_reservations
    SET status = 'completed'
    WHERE id = ${reservationId}
      AND status = 'reserved'
  `;

  const rows = await sql`
    SELECT id, status
    FROM stock_reservations
    WHERE id = ${reservationId}
    LIMIT 1
  `;

  if (!rows.length) {
    throw new Error("Prenotazione stock non trovata");
  }

  if (rows[0].status !== "completed") {
    throw new Error(
      "La prenotazione non risulta completata: " + rows[0].status
    );
  }

  return true;
}

/*
 * Prenota l'invio dell'email.
 * Impedisce a due webhook contemporanei di inviare
 * la stessa email.
 *
 * Se un precedente tentativo è rimasto bloccato
 * nello stato "sending", dopo 5 minuti può essere ripreso.
 */
async function claimOrderEmail(sql, reservationId) {
  const rows = await sql`
    UPDATE stock_reservations
    SET
      email_status = 'sending',
      email_attempt_at = NOW(),
      email_error = NULL
    WHERE id = ${reservationId}
      AND status = 'completed'
      AND (
        email_status IN ('pending', 'failed')
        OR (
          email_status = 'sending'
          AND email_attempt_at < NOW() - INTERVAL '5 minutes'
        )
      )
    RETURNING id
  `;

  return rows.length > 0;
}

async function markEmailSent(sql, reservationId) {
  await sql`
    UPDATE stock_reservations
    SET
      email_status = 'sent',
      email_sent_at = NOW(),
      email_error = NULL
    WHERE id = ${reservationId}
      AND status = 'completed'
  `;
}

async function markEmailFailed(sql, reservationId, error) {
  const message = String(error?.message || error || "Errore email").slice(0, 1000);

  await sql`
    UPDATE stock_reservations
    SET
      email_status = 'failed',
      email_error = ${message}
    WHERE id = ${reservationId}
      AND status = 'completed'
      AND email_status = 'sending'
  `;
}

async function buildOrder(session) {
  const lineItems = await stripe.checkout.sessions.listLineItems(
    session.id,
    { limit: 100 }
  );

  const products = lineItems.data.filter(
    item => !String(item.description || "").startsWith("Spedizione ")
  );

  const shipping = lineItems.data.filter(
    item => String(item.description || "").startsWith("Spedizione ")
  );

  const address =
    session.shipping_details?.address ||
    session.customer_details?.address ||
    {};

  const metadata = session.metadata || {};

  const shippingCountryName =
    metadata.shippingCountryName ||
    address.country ||
    "Non specificato";

  const homeDelivery = metadata.homeDelivery === "true";

  const shippingAmount = Number(metadata.shippingAmount || 0);
  const shippingBaseAmount = Number(metadata.shippingBaseAmount || 0);
  const homeDeliveryAmount = Number(metadata.homeDeliveryAmount || 0);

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

async function sendOrderEmail(order) {
  if (!process.env.ORDER_EMAIL_TO) {
    throw new Error("Variabile ORDER_EMAIL_TO non configurata");
  }

  if (!process.env.RESEND_API_KEY) {
    throw new Error("Variabile RESEND_API_KEY non configurata");
  }

  if (!process.env.RESEND_FROM_EMAIL) {
    throw new Error("Variabile RESEND_FROM_EMAIL non configurata");
  }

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
  const customerName = customer.name || "Cliente";
  const customerEmail = customer.email || "Non disponibile";
  const phone = customer.phone || "Non disponibile";

  const productRows = products.map(item => `
    <tr>
      <td style="padding:10px;border-bottom:1px solid #ddd;">
        ${escapeHtml(item.description)}
      </td>
      <td style="padding:10px;border-bottom:1px solid #ddd;text-align:center;">
        ${Number(item.quantity || 0)}
      </td>
      <td style="padding:10px;border-bottom:1px solid #ddd;text-align:right;">
        ${euro(item.amount_total)}
      </td>
    </tr>
  `).join("");

  const addressParts = [
    address.line1,
    address.line2,
    address.postal_code,
    address.city,
    address.state,
    address.country
  ].filter(Boolean);

  const fullAddress = addressParts.length
    ? addressParts.map(escapeHtml).join(", ")
    : "Indirizzo non disponibile";

  const shippingDetails = `
    <p><strong>Paese:</strong> ${escapeHtml(shippingCountryName)}</p>
    <p><strong>Spedizione:</strong> ${euro(shippingBaseAmount)}</p>
    <p><strong>Consegna a domicilio:</strong> ${
      homeDelivery ? "Sì" : "No"
    }</p>
    ${
      homeDelivery
        ? `<p><strong>Supplemento domicilio:</strong> ${euro(homeDeliveryAmount)}</p>`
        : ""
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
          ${
            productRows ||
            '<tr><td colspan="3">Nessun prodotto trovato</td></tr>'
          }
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

  const result = await resend.emails.send({
    from: process.env.RESEND_FROM_EMAIL,
    to: process.env.ORDER_EMAIL_TO,
    subject: `Nuovo ordine Luko Lab Custom - ${session.id}`,
    html
  });

  if (result.error) {
    throw new Error(result.error.message || "Invio email non riuscito");
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).send("Metodo non consentito");
  }

  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error("STRIPE_WEBHOOK_SECRET non configurata");
    return res.status(500).send("Webhook non configurato");
  }

  const signature = getHeader(req, "stripe-signature");

  if (!signature) {
    return res.status(400).send("Firma Stripe mancante");
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    console.error("Firma webhook non valida:", error.message);
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  let sql;

  try {
    sql = getSql();

    await prepareReservationTable(sql);

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        const reservationId = session.metadata?.reservationId;

        if (session.payment_status !== "paid") {
          break;
        }

        await completeReservation(sql, reservationId);

        const claimed = await claimOrderEmail(sql, reservationId);

        if (!claimed) {
          break;
        }

        try {
          const order = await buildOrder(session);
          await sendOrderEmail(order);
          await markEmailSent(sql, reservationId);
        } catch (emailError) {
          console.error("Errore invio email ordine:", emailError);

          await markEmailFailed(sql, reservationId, emailError);

          throw emailError;
        }

        break;
      }

      case "checkout.session.expired": {
        const session = event.data.object;

        await releaseReservation(
          sql,
          session.metadata?.reservationId
        );

        break;
      }

      case "checkout.session.async_payment_failed": {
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
    console.error("Errore gestione webhook:", error);

    return res.status(500).json({
      error: "Errore durante la gestione del webhook"
    });
  }
};
