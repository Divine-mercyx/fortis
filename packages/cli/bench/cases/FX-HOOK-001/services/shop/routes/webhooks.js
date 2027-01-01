const router = require('express').Router();
const db = require('../db');

router.post('/paystack', async (req, res) => { // @hit
  const event = req.body;
  if (event.event === 'charge.success') {
    await db.query('update wallets set balance = balance + $1 where email = $2', [event.data.amount, event.data.customer.email]);
  }
  res.sendStatus(200);
});
router.get('/paystack/status', (req, res) => res.json({ ok: true }));

module.exports = router;
