const router = require('express').Router();
const { credit } = require('../credits');

// Checked by verifyKora, where server.js plugs this router in.
router.post('/kora', async (req, res) => {
  if (req.body.event === 'charge.success') await credit(req.body.data.reference);
  res.sendStatus(200);
});

module.exports = router;
