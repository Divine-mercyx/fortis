const router = require('express').Router();
// The webhook for these payments is in another service.
router.post('/paystack/initialize', async (req, res) => {
  res.json(await start(req.body.orderId));
});
