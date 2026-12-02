const functions = require('firebase-functions');
const admin     = require('firebase-admin');
const stripe    = require('stripe')(functions.config().stripe.secret_key);

admin.initializeApp();
const db = admin.firestore();

const PRICE_IDS = {
  athlete_monthly:  functions.config().stripe.price_athlete_monthly,
  athlete_yearly:   functions.config().stripe.price_athlete_yearly,
  trainer_lifetime: functions.config().stripe.price_trainer_lifetime,
};

const APP_URL = functions.config().app.url;

// ── Create Stripe checkout session ──
exports.createCheckoutSession = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');

  const { plan } = data; // 'athlete_monthly' | 'athlete_yearly' | 'trainer_lifetime'
  const uid   = context.auth.uid;
  const email = context.auth.token.email;

  if (!PRICE_IDS[plan]) {
    throw new functions.https.HttpsError('invalid-argument', 'Invalid plan.');
  }

  const isOneTime = plan === 'trainer_lifetime';

  // Reuse existing Stripe customer if available
  const userDoc = await db.collection('users').doc(uid).get();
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
exports.createPortalSession = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');

  const userDoc = await db.collection('users').doc(context.auth.uid).get();
  const customerId = userDoc.data()?.stripeCustomerId;
  if (!customerId) throw new functions.https.HttpsError('not-found', 'No billing account found.');

  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${APP_URL}/settings.html`,
  });

  return { url: session.url };
});

// ── Stripe webhook ──
exports.stripeWebhook = functions.https.onRequest(async (req, res) => {
  const sig     = req.headers['stripe-signature'];
  const secret  = functions.config().stripe.webhook_secret;
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, secret);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const session      = event.data.object;
  const firebaseUID  = session.metadata?.firebaseUID;
  const plan         = session.metadata?.plan;

  switch (event.type) {
    case 'checkout.session.completed': {
      if (!firebaseUID) break;
      const isLifetime = plan === 'trainer_lifetime';
      await db.collection('users').doc(firebaseUID).update({
        subscriptionStatus: isLifetime ? 'lifetime' : 'active',
        subscriptionPlan:   plan,
        subscriptionEnd:    isLifetime ? null : null, // set on invoice.paid
        stripeCustomerId:   session.customer,
      });
      break;
    }

    case 'invoice.paid': {
      // Extend subscription end date
      const customerId = session.customer;
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', customerId).limit(1).get();
      if (!snap.empty) {
        const periodEnd = new Date(session.lines?.data?.[0]?.period?.end * 1000);
        await snap.docs[0].ref.update({
          subscriptionStatus: 'active',
          subscriptionEnd:    periodEnd.toISOString(),
        });
      }
      break;
    }

    case 'invoice.payment_failed': {
      const customerId = session.customer;
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', customerId).limit(1).get();
      if (!snap.empty) {
        await snap.docs[0].ref.update({ subscriptionStatus: 'past_due' });
      }
      break;
    }

    case 'customer.subscription.deleted': {
      const customerId = session.customer;
      const snap = await db.collection('users')
        .where('stripeCustomerId', '==', customerId).limit(1).get();
      if (!snap.empty) {
        await snap.docs[0].ref.update({
          subscriptionStatus: 'inactive',
          subscriptionEnd:    null,
        });
      }
      break;
    }
  }

  res.json({ received: true });
});
