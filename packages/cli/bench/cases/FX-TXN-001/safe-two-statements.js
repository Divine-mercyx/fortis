const db = require('./db');

async function transfer(from, to, amount) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('update wallets set balance = balance - $1 where user_id = $2', [amount, from]);
    await client.query('update wallets set balance = balance + $1 where user_id = $2', [amount, to]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function move(client, from, to, amount) {
  await client.query('update wallets set balance = balance - $1 where user_id = $2', [amount, from]);
  await client.query('update wallets set balance = balance + $1 where user_id = $2', [amount, to]);
}

async function charge(userId, fee) {
  await db.query('update wallets set balance = balance - $1 where user_id = $2 and balance >= $1', [fee, userId]);
}

module.exports = { transfer, move, charge };
