const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const admin  = require('firebase-admin');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

admin.initializeApp();
const db = admin.firestore();

const PRICE_IDS = {
  athlete_monthly:  process.env.PRICE_ATHLETE_MONTHLY,
  athlete_yearly:   process.env.PRICE_ATHLETE_YEARLY,
  trainer_lifetime: process.env.PRICE_TRAINER_LIFETIME,
};

const APP_URL = process.env.APP_URL;

// ── Create Stripe checkout session ──
exports.createCheckoutSession = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be signed in.');

  const { plan } = request.data;
  const uid   = request.auth.uid;
  const email = request.auth.token.email;

  if (!PRICE_IDS[plan]) throw new HttpsError('invalid-argument', 'Invalid plan.');

  const isOneTime = plan === 'trainer_lifetime';

  const userDoc  = await db.collection('users').doc(uid).get();
  const userData = userDoc.data() || {};
  let customerId = userData.stripeCustomerId;

  if (!customerId) {
    const customer = await stripe.customers.create({ email, metadata: { firebaseUID: uid } });
    customerId = customer.id;
    await db.collection('users').doc(uid).update({ stripeCustomerId: customerId });
  }

  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: isOneTime ? 'payment' : 'subscription',
    line_items: [{ price: PRICE_IDS[plan], quantity: 1 }],
    success_url: `${APP_URL}/subscribe-success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url:  `${APP_URL}/subscribe.html?cancelled=true`,
    billing_address_collection: 'auto',
    allow_promotion_codes: true,
    metadata: { firebaseUID: uid, plan },
  });

  return { url: session.url };
});

// ── Create Stripe customer portal session ──
exports.createPortalSession = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be signed in.');

  const userDoc    = await db.collection('users').doc(request.auth.uid).get();
  const customerId = userDoc.data()?.stripeCustomerId;
  if (!customerId) throw new HttpsError('not-found', 'No billing account found.');

  const session = await stripe.billingPortal.sessions.create({
    customer:   customerId,
    return_url: `${APP_URL}/settings.html`,
  });

  return { url: session.url };
});

// ── Stripe webhook ──
exports.stripeWebhook = onRequest({ rawBody: true }, async (req, res) => {
  const sig    = req.headers['stripe-signature'];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, secret);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const obj         = event.data.object;
  const firebaseUID = obj.metadata?.firebaseUID;
  const plan        = obj.metadata?.plan;

  switch (event.type) {
    case 'checkout.session.completed': {
      if (!firebaseUID) break;
      const isLifetime = plan === 'trainer_lifetime';
      await db.collection('users').doc(firebaseUID).update({
        subscriptionStatus: isLifetime ? 'lifetime' : 'active',
        subscriptionPlan:   plan,
        stripeCustomerId:   obj.customer,
      });
      break;
    }
    case 'invoice.paid': {
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', obj.customer).limit(1).get();
      if (!snap.empty) {
        const periodEnd = new Date((obj.lines?.data?.[0]?.period?.end || 0) * 1000);
        await snap.docs[0].ref.update({
          subscriptionStatus: 'active',
          subscriptionEnd:    periodEnd.toISOString(),
        });
      }
      break;
    }
    case 'invoice.payment_failed': {
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', obj.customer).limit(1).get();
      if (!snap.empty) await snap.docs[0].ref.update({ subscriptionStatus: 'past_due' });
      break;
    }
    case 'customer.subscription.deleted': {
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', obj.customer).limit(1).get();
      if (!snap.empty) await snap.docs[0].ref.update({
        subscriptionStatus: 'inactive',
        subscriptionEnd:    null,
      });
      break;
    }
  }

  res.json({ received: true });
});
