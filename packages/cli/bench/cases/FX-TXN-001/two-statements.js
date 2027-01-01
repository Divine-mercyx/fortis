const db = require('./db');

async function transfer(from, to, amount) {
  await db.query('update wallets set balance = balance - $1 where user_id = $2', [amount, from]); // @hit
  await db.query('update wallets set balance = balance + $1 where user_id = $2', [amount, to]);
}

async function settle(merchantId, amount) {
  await prisma.wallet.update({ where: { id: 'float' }, data: { balance: { decrement: amount } } }); // @hit
  await prisma.wallet.update({ where: { id: merchantId }, data: { balance: { increment: amount } } });
}

module.exports = { transfer, settle };
