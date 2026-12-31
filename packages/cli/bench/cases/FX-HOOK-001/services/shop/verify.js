const crypto = require('crypto');

function verifyKora(req, res, next) {
  const expected = crypto.createHmac('sha256', process.env.KORA_SECRET_KEY).update(JSON.stringify(req.body.data)).digest('hex');
  if (req.headers['x-korapay-signature'] !== expected) return res.sendStatus(401);
  next();
}

module.exports = { verifyKora };
