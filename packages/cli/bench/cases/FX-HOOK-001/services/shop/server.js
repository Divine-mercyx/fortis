const express = require('express');
const { verifyKora } = require('./verify');

const app = express();
app.use(express.json());
app.use('/webhooks', require('./routes/webhooks'));
app.use('/kora-webhooks', verifyKora, require('./routes/kora'));
app.listen(3000);
